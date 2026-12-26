import type { Album, MusicRequest, Prisma } from "@prisma/client";
import { config } from "../config";
import { recordMusicRequestAction } from "../metrics";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import {
    acquireUserScopedLock,
    USER_LOCK_NAMESPACES,
} from "../utils/advisoryLocks";
import {
    createAlbumDownloadJob,
    resolveAlbumDownloadArtistName,
    type AlbumDownloadJobResult,
    type CreateAlbumDownloadJobParams,
} from "./albumDownloadJobs";
import { ALBUM_DOWNLOAD_QUEUE_OWNER } from "./albumDownloadQueueOwnership";
import { hasAlbumStop } from "./download/youtubeStopPolicy";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "./downloadJobStatus";
import {
    findReachedLimit,
    loadRequestAllowances,
    ONE_DAY_MS,
    OPEN_REQUEST_STATUSES,
    remainingRequests,
    type RequestLimitCode,
} from "./musicRequestLimits";
import {
    isPlayRequest,
    isSongRequest,
    type MusicRequestOrigin,
    withoutListener,
} from "./musicRequestOrigin";
import { approveSongRequest } from "./musicRequestSongs";
import {
    buildRequestNotificationMetadata,
    listAdminRecipientIds,
    notificationService,
} from "./notificationService";

const log = logger.child("MusicRequestService");
/** A request as an administrator sees it, without the listener of a play. */
type ReviewedRequest = Omit<MusicRequest, "userId"> & { userId: string | null };
const DEFAULT_REQUEST_LIST_LIMIT = 50;

type RequestLibraryLinks = {
    albumId: string | null;
    artistId: string | null;
};
type RequestDownloadLink = { downloadStatus: string | null };
type LinkableRequest = Pick<
    MusicRequest,
    "rgMbid" | "artistMbid" | "downloadJobId"
>;
type AlbumLink = Pick<Album, "id" | "rgMbid" | "location" | "artistId">;
type ReviewableRequestStatus = "pending" | "failed";

/** Stable persisted status vocabulary for the request queue. */
export const MUSIC_REQUEST_STATUSES = [
    "pending",
    "approved",
    "denied",
    "fulfilled",
    "failed",
    "cancelled",
] as const;

/** Persisted request status accepted by administrator list filtering. */
export type MusicRequestStatus = (typeof MUSIC_REQUEST_STATUSES)[number];
/** Stable reason returned when a request transition conflicts. */
export type RequestConflictReason =
    "not_reviewable" | "open_request_exists" | "cancellation_pending";
/** Create-time conflict and quota decisions exposed to the route boundary. */
export type MusicRequestErrorCode =
    | "already_in_library"
    | "already_requested"
    | "already_downloading"
    | "recently_denied"
    | RequestLimitCode;

/** Stable service failure used by the route's HTTP conflict mapping. */
export class MusicRequestServiceError extends Error {
    constructor(
        public readonly code: MusicRequestErrorCode,
        message: string,
        public readonly retryAfter?: Date,
    ) {
        super(message);
        this.name = "MusicRequestServiceError";
    }
}

/** Bounded filters accepted by music request list services. */
export interface MusicRequestListOptions {
    status?: MusicRequestStatus;
    /** Defaults to requests that people made. */
    origin?: MusicRequestOrigin;
    limit: number;
    offset: number;
}

/** Paged music request result returned by list services. */
export interface MusicRequestPage<T> {
    requests: T[];
    total: number;
    offset: number;
    limit: number;
}

/** Validated album request input from the HTTP boundary. */
export interface CreateMusicRequestInput {
    artistName: string;
    albumTitle: string;
    artistMbid?: string;
    rgMbid: string;
    note?: string;
}

/** Result of an ownership-safe or administrator request transition. */
export type RequestTransitionResult =
    | { kind: "not_found" }
    | { kind: "conflict"; reason: RequestConflictReason }
    | { kind: "updated"; request: MusicRequest };

/** Album dispatcher input returned only for a fresh approval job. */
export interface AlbumDownloadDispatch {
    jobId: string;
    type: "album";
    mbid: string;
    subject: string;
    artistName?: string;
    artistMbid?: string;
    albumTitle?: string;
}

/** Fresh approval job that the caller must enqueue on its own queue. */
export type DownloadDispatch =
    AlbumDownloadDispatch | { type: "track"; jobId: string };

/** Approval result including optional background dispatch ownership. */
export type ApprovalResult =
    | { kind: "not_found" }
    | { kind: "conflict"; reason: RequestConflictReason }
    | {
          kind: "updated";
          request: MusicRequest;
          duplicate: boolean;
          dispatch: DownloadDispatch | null;
      };

/** Optional values that change how a request is approved. */
export interface ApproveRequestOptions {
    /** Name resolved earlier by a bounded bulk-approval caller. */
    verifiedArtistName?: string;
    /**
     * The requester's policy approves this request, so no administrator
     * reviewed it. The given administrator only owns the download.
     */
    automatic?: boolean;
}

function isP2002(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
    );
}

/** Trim optional text and collapse blank input to undefined. */
export function normalizeOptionalText(value?: string): string | undefined {
    const normalized = value?.trim();
    return normalized ? normalized : undefined;
}

function cooldownError(cooldownUntil: Date): never {
    recordMusicRequestAction("rejected_cooldown");
    throw new MusicRequestServiceError(
        "recently_denied",
        "This album was declined recently and can be requested again later",
        cooldownUntil,
    );
}

function duplicateError(code: MusicRequestErrorCode, message: string): never {
    recordMusicRequestAction("rejected_duplicate");
    throw new MusicRequestServiceError(code, message);
}

async function rejectIfOwned(rgMbid: string): Promise<void> {
    // Library rows with synthetic `temp-` or `federation:` rgMbids cannot match
    // a real release-group MBID here; administrator review is the backstop.
    const owned = await prisma.album.findFirst({
        where: { rgMbid, location: "LIBRARY" },
        select: { id: true },
    });
    if (owned)
        duplicateError("already_in_library", "Album is already in the library");
}

async function rejectIfOpenRequest(rgMbid: string): Promise<void> {
    const open = await prisma.musicRequest.findFirst({
        where: { rgMbid, status: { in: [...OPEN_REQUEST_STATUSES] } },
        select: { id: true },
    });
    if (open)
        duplicateError("already_requested", "Album has already been requested");
}

async function rejectIfDownloading(rgMbid: string): Promise<void> {
    const active = await prisma.downloadJob.findFirst({
        where: {
            targetMbid: rgMbid,
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
        },
        select: { id: true },
    });
    if (active)
        duplicateError("already_downloading", "Album is already downloading");
}

async function rejectIfCoolingDown(rgMbid: string): Promise<void> {
    if (config.requests.deniedCooldownDays === 0) return;
    const denied = await prisma.musicRequest.findFirst({
        where: {
            rgMbid,
            status: "denied",
            cooldownUntil: { gt: new Date() },
        },
        select: { cooldownUntil: true },
        orderBy: { cooldownUntil: "desc" },
    });
    if (denied?.cooldownUntil) cooldownError(denied.cooldownUntil);
}

async function rejectIfAtLimit(
    transaction: Prisma.TransactionClient,
    userId: string,
): Promise<void> {
    const reached = findReachedLimit(
        await loadRequestAllowances(transaction, userId),
    );
    if (!reached) return;
    recordMusicRequestAction("rejected_cap");
    throw new MusicRequestServiceError(reached.code, reached.message);
}

/** Ask every administrator to review a request. Never fails the submission. */
export async function notifyAdminsOfSubmission(
    request: MusicRequest,
): Promise<void> {
    try {
        const [requester, adminIds] = await Promise.all([
            prisma.user.findUnique({
                where: { id: request.userId },
                select: { username: true },
            }),
            listAdminRecipientIds(),
        ]);
        const metadata = buildRequestNotificationMetadata(request);
        const outcomes = await Promise.allSettled(
            adminIds.map((adminId) =>
                notificationService.notifyRequestSubmitted(
                    adminId,
                    requester?.username || "A user",
                    metadata,
                ),
            ),
        );
        if (outcomes.some((outcome) => outcome.status === "rejected")) {
            log.warn("One or more request submission notifications failed", {
                requestId: request.id,
            });
        }
    } catch (error) {
        log.warn("Request submission notification fan-out failed", {
            requestId: request.id,
            error,
        });
    }
}

/**
 * Store a pending request while the user is below every limit. The lock makes
 * parallel submissions of one user wait, so that none of them can pass a limit.
 */
function storeWithinLimits(
    userId: string,
    input: CreateMusicRequestInput,
): Promise<MusicRequest> {
    return prisma.$transaction(async (transaction) => {
        await acquireUserScopedLock(
            transaction,
            USER_LOCK_NAMESPACES.musicRequestCreate,
            userId,
        );
        await rejectIfAtLimit(transaction, userId);
        return transaction.musicRequest.create({
            data: {
                userId,
                type: "album",
                artistName: input.artistName,
                albumTitle: input.albumTitle,
                artistMbid: input.artistMbid,
                rgMbid: input.rgMbid,
                note: normalizeOptionalText(input.note),
            },
        });
    });
}

/** Create one pending album request after ordered deduplication and limit checks. */
export async function createRequest(
    userId: string,
    input: CreateMusicRequestInput,
): Promise<MusicRequest> {
    // The deduplication reads are intentionally best effort. Races may create
    // cross-user duplicates; approval shares active jobs and re-checks ownership
    // before starting a download.
    await rejectIfOwned(input.rgMbid);
    await rejectIfOpenRequest(input.rgMbid);
    await rejectIfDownloading(input.rgMbid);
    await rejectIfCoolingDown(input.rgMbid);
    try {
        const request = await storeWithinLimits(userId, input);
        recordMusicRequestAction("created");
        log.info("Music request created", { requestId: request.id, userId });
        return request;
    } catch (error) {
        if (isP2002(error)) {
            duplicateError(
                "already_requested",
                "Album has already been requested",
            );
        }
        throw error;
    }
}

function mapPreferredAlbums(albums: AlbumLink[]): Map<string, AlbumLink> {
    const preferred = new Map<string, AlbumLink>();
    for (const album of albums) {
        const current = preferred.get(album.rgMbid);
        if (
            !current ||
            (current.location !== "LIBRARY" && album.location === "LIBRARY")
        ) {
            preferred.set(album.rgMbid, album);
        }
    }
    return preferred;
}

async function attachLibraryLinks<T extends LinkableRequest>(
    rows: T[],
): Promise<Array<T & RequestLibraryLinks>> {
    if (rows.length === 0) return [];
    const rgMbids = [...new Set(rows.map((row) => row.rgMbid))];
    const albums = await prisma.album.findMany({
        where: { rgMbid: { in: rgMbids } },
        select: { id: true, rgMbid: true, location: true, artistId: true },
    });
    const albumsByMbid = mapPreferredAlbums(albums);
    const artistsByMbid = await resolveFallbackArtists(rows, albumsByMbid);
    return addLibraryLinks(rows, albumsByMbid, artistsByMbid);
}

async function resolveFallbackArtists<T extends LinkableRequest>(
    rows: T[],
    albumsByMbid: Map<string, AlbumLink>,
): Promise<Map<string, string>> {
    const fallbackMbids = [
        ...new Set(
            rows
                .filter((row) => !albumsByMbid.has(row.rgMbid))
                .map((row) => row.artistMbid)
                .filter((mbid): mbid is string => mbid !== null),
        ),
    ];
    const artists = fallbackMbids.length
        ? await prisma.artist.findMany({
              where: { mbid: { in: fallbackMbids } },
              select: { id: true, mbid: true },
          })
        : [];
    return new Map(artists.map((artist) => [artist.mbid, artist.id]));
}

function addLibraryLinks<T extends LinkableRequest>(
    rows: T[],
    albumsByMbid: Map<string, AlbumLink>,
    artistsByMbid: Map<string, string>,
): Array<T & RequestLibraryLinks> {
    return rows.map((row) => {
        const album = albumsByMbid.get(row.rgMbid);
        return {
            ...row,
            albumId: album?.id ?? null,
            artistId:
                album?.artistId ??
                (row.artistMbid
                    ? (artistsByMbid.get(row.artistMbid) ?? null)
                    : null),
        };
    });
}

async function attachDownloadStatuses<T extends LinkableRequest>(
    rows: T[],
): Promise<Array<T & RequestDownloadLink>> {
    const jobIds = [
        ...new Set(
            rows.flatMap((row) =>
                row.downloadJobId ? [row.downloadJobId] : [],
            ),
        ),
    ];
    const jobs = jobIds.length
        ? await prisma.downloadJob.findMany({
              where: { id: { in: jobIds } },
              select: { id: true, status: true },
          })
        : [];
    const statuses = new Map(jobs.map((job) => [job.id, job.status]));
    return rows.map((row) => ({
        ...row,
        downloadStatus: row.downloadJobId
            ? (statuses.get(row.downloadJobId) ?? null)
            : null,
    }));
}

async function enrichRequestRows<T extends LinkableRequest>(
    rows: T[],
): Promise<Array<T & RequestLibraryLinks & RequestDownloadLink>> {
    const linked = await attachLibraryLinks(rows);
    return attachDownloadStatuses(linked);
}

function listOptions(
    options?: MusicRequestListOptions,
): MusicRequestListOptions {
    return (
        options ?? {
            limit: DEFAULT_REQUEST_LIST_LIMIT,
            offset: 0,
        }
    );
}

/** List the caller's filtered request history newest first. */
export async function listRequestsForUser(
    userId: string,
    requestedOptions?: MusicRequestListOptions,
): Promise<
    MusicRequestPage<MusicRequest & RequestLibraryLinks & RequestDownloadLink>
> {
    const options = listOptions(requestedOptions);
    const where = {
        userId,
        origin: options.origin ?? "user",
        ...(options.status ? { status: options.status } : {}),
    };
    const [rows, total] = await Promise.all([
        prisma.musicRequest.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: options.offset,
            take: options.limit,
        }),
        prisma.musicRequest.count({ where }),
    ]);
    return {
        requests: await enrichRequestRows(rows),
        total,
        offset: options.offset,
        limit: options.limit,
    };
}

/** Current feature availability and what the caller may still request. */
export interface RequestAvailability {
    enabled: true;
    /** Null while a personal weekly limit replaces the daily cap. */
    remainingToday: number | null;
    dailyCap: number | null;
    /** Null without a personal weekly limit. */
    remainingThisWeek: number | null;
    weeklyCap: number | null;
    /** Null without a personal limit for open requests. */
    remainingOpen: number | null;
    openCap: number | null;
    deniedCooldownDays: number;
}

/** Return current feature availability and the caller's request limits. */
export async function getRequestAvailability(
    userId: string,
): Promise<RequestAvailability> {
    const { daily, weekly, open } = await loadRequestAllowances(prisma, userId);
    return {
        enabled: true,
        remainingToday: remainingRequests(daily),
        dailyCap: daily?.limit ?? null,
        remainingThisWeek: remainingRequests(weekly),
        weeklyCap: weekly?.limit ?? null,
        remainingOpen: remainingRequests(open),
        openCap: open?.limit ?? null,
        deniedCooldownDays: config.requests.deniedCooldownDays,
    };
}

/** Cancel the caller's pending request without revealing other users' rows. */
export async function cancelOwnRequest(
    userId: string,
    id: string,
): Promise<RequestTransitionResult> {
    const changed = await prisma.musicRequest.updateMany({
        where: { id, userId, status: "pending" },
        data: { status: "cancelled" },
    });
    if (changed.count === 0) {
        const own = await prisma.musicRequest.findFirst({
            where: { id, userId },
            select: { id: true, status: true },
        });
        return own
            ? { kind: "conflict", reason: "not_reviewable" }
            : { kind: "not_found" };
    }
    const request = await prisma.musicRequest.findUnique({ where: { id } });
    if (!request) return { kind: "not_found" };
    recordMusicRequestAction("cancelled");
    log.info("Music request cancelled", { requestId: id, userId });
    return { kind: "updated", request };
}

/**
 * List one bounded administrator queue page. Requests that a person made name
 * the requester. Requests that a finished play made never name the listener.
 */
export async function listAllRequests(
    requestedOptions?: MusicRequestListOptions,
): Promise<
    MusicRequestPage<
        ReviewedRequest &
            RequestLibraryLinks &
            RequestDownloadLink & {
                user: { id: string; username: string } | null;
            }
    >
> {
    const options = listOptions(requestedOptions);
    const where = {
        origin: options.origin ?? "user",
        ...(options.status ? { status: options.status } : {}),
    };
    const [rows, total] = await Promise.all([
        prisma.musicRequest.findMany({
            where,
            include: { user: { select: { id: true, username: true } } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: options.offset,
            take: options.limit,
        }),
        prisma.musicRequest.count({ where }),
    ]);
    const enriched = await enrichRequestRows(rows);
    return {
        requests: enriched.map((row) => ({
            ...withoutListener(row),
            user: isPlayRequest(row) ? null : row.user,
        })),
        total,
        offset: options.offset,
        limit: options.limit,
    };
}

/** Count the requests that people made by status, zero-filling absent groups. */
export async function getRequestCounts(): Promise<
    Record<MusicRequestStatus, number>
> {
    const counts: Record<MusicRequestStatus, number> = {
        pending: 0,
        approved: 0,
        denied: 0,
        fulfilled: 0,
        failed: 0,
        cancelled: 0,
    };
    const grouped = await prisma.musicRequest.groupBy({
        by: ["status"],
        where: {
            origin: "user",
            status: { in: [...MUSIC_REQUEST_STATUSES] },
        },
        _count: { _all: true },
    });
    for (const row of grouped) {
        if (isMusicRequestStatus(row.status))
            counts[row.status] = row._count._all;
    }
    return counts;
}

function isMusicRequestStatus(status: string): status is MusicRequestStatus {
    return (MUSIC_REQUEST_STATUSES as readonly string[]).includes(status);
}

function approvalJobParams(
    request: MusicRequest,
    adminId: string,
    rootFolderPath: string,
): CreateAlbumDownloadJobParams {
    return {
        userId: adminId,
        mbid: request.rgMbid,
        subject: `${request.artistName} - ${request.albumTitle}`,
        artistName: request.artistName,
        artistMbid: request.artistMbid ?? undefined,
        albumTitle: request.albumTitle,
        downloadType: "library",
        rootFolderPath,
        metadata: {
            queuedVia: ALBUM_DOWNLOAD_QUEUE_OWNER,
            noFallback: true,
        },
    };
}

function approvalDispatch(
    request: MusicRequest,
    jobResult: AlbumDownloadJobResult,
): AlbumDownloadDispatch | null {
    if (jobResult.duplicate) return null;
    return {
        jobId: jobResult.job.id,
        type: "album",
        mbid: request.rgMbid,
        subject: `${request.artistName} - ${request.albumTitle}`,
        artistName: jobResult.verifiedArtistName,
        artistMbid: request.artistMbid ?? undefined,
        albumTitle: request.albumTitle,
    };
}

/** Who owns the download, and who reviewed the request. */
interface Approver {
    ownerId: string;
    /** Null when the requester's policy approved the request. */
    reviewerId: string | null;
}

class ApprovalStatusConflict extends Error {}
class ApprovalStopConflict extends Error {}

async function transitionToApproved(
    transaction: Prisma.TransactionClient,
    reviewerId: string | null,
    requestId: string,
    observedStatus: ReviewableRequestStatus,
): Promise<boolean> {
    try {
        const changed = await transaction.musicRequest.updateMany({
            where: { id: requestId, status: observedStatus },
            data: {
                status: "approved",
                reviewedById: reviewerId,
                reviewedAt: new Date(),
            },
        });
        return changed.count > 0;
    } catch (error) {
        if (isP2002(error)) throw new ApprovalStatusConflict();
        throw error;
    }
}

async function approveWithJob(
    approver: Approver,
    request: MusicRequest,
    rootFolderPath: string,
    observedStatus: ReviewableRequestStatus,
    verifiedArtistName?: string,
): Promise<ApprovalResult> {
    return prisma.$transaction(async (transaction) => {
        const changed = await transitionToApproved(
            transaction,
            approver.reviewerId,
            request.id,
            observedStatus,
        );
        if (!changed)
            return { kind: "conflict", reason: "not_reviewable" } as const;
        const jobResult = await createAlbumDownloadJob(
            approvalJobParams(request, approver.ownerId, rootFolderPath),
            transaction,
            verifiedArtistName,
        );
        if (jobResult.duplicate && hasAlbumStop(jobResult.job.metadata))
            throw new ApprovalStopConflict();
        const updated = await transaction.musicRequest.update({
            where: { id: request.id },
            data: { downloadJobId: jobResult.job.id },
        });
        return {
            kind: "updated",
            request: updated,
            duplicate: jobResult.duplicate,
            dispatch: approvalDispatch(request, jobResult),
        } as const;
    });
}

async function bestEffortApprovalNotification(
    request: MusicRequest,
): Promise<void> {
    try {
        await notificationService.notifyRequestApproved(
            request.userId,
            buildRequestNotificationMetadata(request),
        );
    } catch (error) {
        log.warn("Request approval notification failed", {
            requestId: request.id,
            error,
        });
    }
}

async function bestEffortFulfillmentNotification(
    request: MusicRequest,
    albumId: string,
): Promise<void> {
    try {
        await notificationService.notifyRequestFulfilled(
            request.userId,
            buildRequestNotificationMetadata(request, albumId),
        );
    } catch (error) {
        log.warn("Request fulfillment notification failed", {
            requestId: request.id,
            error,
        });
    }
}

async function fulfillOwnedRequest(
    reviewerId: string | null,
    request: MusicRequest,
    observedStatus: ReviewableRequestStatus,
    albumId: string,
): Promise<ApprovalResult> {
    const changed = await prisma.musicRequest.updateMany({
        where: { id: request.id, status: observedStatus },
        data: {
            status: "fulfilled",
            reviewedById: reviewerId,
            reviewedAt: new Date(),
        },
    });
    if (changed.count === 0) {
        return { kind: "conflict", reason: "not_reviewable" };
    }
    const updated = await prisma.musicRequest.findUnique({
        where: { id: request.id },
    });
    if (!updated) return { kind: "not_found" };
    recordMusicRequestAction("fulfilled");
    log.info("Owned music request fulfilled during approval", {
        requestId: request.id,
        reviewerId,
    });
    await bestEffortFulfillmentNotification(updated, albumId);
    return {
        kind: "updated",
        request: updated,
        duplicate: true,
        dispatch: null,
    };
}

function isReviewableStatus(status: string): status is ReviewableRequestStatus {
    return status === "pending" || status === "failed";
}

async function hasOtherOpenRequest(request: MusicRequest): Promise<boolean> {
    if (request.status !== "failed") return false;
    const open = await prisma.musicRequest.findFirst({
        where: {
            id: { not: request.id },
            userId: request.userId,
            rgMbid: request.rgMbid,
            status: { in: [...OPEN_REQUEST_STATUSES] },
        },
        select: { id: true },
    });
    return open !== null;
}

async function approveWithActiveJobFallback(
    approver: Approver,
    request: MusicRequest,
    observedStatus: ReviewableRequestStatus,
    rootFolderPath: string,
    verifiedArtistName?: string,
): Promise<ApprovalResult> {
    // Retry admission inside the same locking path. A competing album can be
    // cancelled between a unique-index conflict and a separate unguarded read.
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await approveWithJob(
                approver,
                request,
                rootFolderPath,
                observedStatus,
                verifiedArtistName,
            );
        } catch (error) {
            if (error instanceof ApprovalStopConflict)
                return { kind: "conflict", reason: "cancellation_pending" };
            if (error instanceof ApprovalStatusConflict)
                return { kind: "conflict", reason: "open_request_exists" };
            if (!isP2002(error) || attempt === 1) throw error;
        }
    }
    throw new Error("Request approval attempts exhausted");
}

/** Approve a pending or failed request and atomically link its shared job. */
export async function approveRequest(
    adminId: string,
    id: string,
    options?: ApproveRequestOptions,
): Promise<ApprovalResult> {
    const request = await prisma.musicRequest.findUnique({ where: { id } });
    if (!request) return { kind: "not_found" };
    // Only an administrator's decision may retry a failed download.
    const isRetryByPolicy = options?.automatic && request.status === "failed";
    if (!isReviewableStatus(request.status) || isRetryByPolicy) {
        return { kind: "conflict", reason: "not_reviewable" };
    }
    const observedStatus = request.status;
    const approver: Approver = {
        ownerId: adminId,
        reviewerId: options?.automatic ? null : adminId,
    };
    if (isSongRequest(request))
        return finishApproval(
            approver,
            await approveSongRequest(adminId, request),
        );
    const owned = await prisma.album.findFirst({
        where: { rgMbid: request.rgMbid, location: "LIBRARY" },
        select: { id: true },
    });
    if (owned) {
        return fulfillOwnedRequest(
            approver.reviewerId,
            request,
            observedStatus,
            owned.id,
        );
    }
    if (await hasOtherOpenRequest(request)) {
        return { kind: "conflict", reason: "open_request_exists" };
    }
    const settings = await getSystemSettings();
    const rootFolderPath = settings?.musicPath || config.music.musicPath;
    const verifiedArtistName =
        options?.verifiedArtistName ??
        (await resolveAlbumDownloadArtistName(request.artistName));
    const result = await approveWithActiveJobFallback(
        approver,
        request,
        observedStatus,
        rootFolderPath,
        verifiedArtistName,
    );
    return finishApproval(approver, result);
}

async function finishApproval(
    { ownerId, reviewerId }: Approver,
    result: ApprovalResult,
): Promise<ApprovalResult> {
    if (result.kind !== "updated") return result;
    const { request } = result;
    const isAutomatic = reviewerId === null;
    const approved = isAutomatic ? "auto_approved" : "approved";
    const action = request.status === "fulfilled" ? "fulfilled" : approved;
    recordMusicRequestAction(action);
    log.info("Music request approved", {
        requestId: request.id,
        adminId: ownerId,
        action,
    });
    // The answer to an automatic request already says that it was approved.
    if (!isAutomatic && !isPlayRequest(request))
        await bestEffortApprovalNotification(request);
    return result;
}

async function bestEffortDenialNotification(
    request: MusicRequest,
    reason?: string,
): Promise<void> {
    try {
        await notificationService.notifyRequestDenied(
            request.userId,
            buildRequestNotificationMetadata(request),
            reason,
        );
    } catch (error) {
        log.warn("Request denial notification failed", {
            requestId: request.id,
            error,
        });
    }
}

function denialCooldownUntil(reviewedAt: Date): Date | null {
    const days = config.requests.deniedCooldownDays;
    return days > 0 ? new Date(reviewedAt.getTime() + days * ONE_DAY_MS) : null;
}

/** Deny a pending or failed request through a conditional transition. */
export async function denyRequest(
    adminId: string,
    id: string,
    reason?: string,
): Promise<RequestTransitionResult> {
    const existing = await prisma.musicRequest.findUnique({ where: { id } });
    if (!existing) return { kind: "not_found" };
    if (!isReviewableStatus(existing.status)) {
        return { kind: "conflict", reason: "not_reviewable" };
    }
    const observedStatus = existing.status;
    const deniedReason = normalizeOptionalText(reason);
    const reviewedAt = new Date();
    const changed = await prisma.musicRequest.updateMany({
        where: { id, status: observedStatus },
        data: {
            status: "denied",
            deniedReason,
            reviewedById: adminId,
            reviewedAt,
            cooldownUntil: denialCooldownUntil(reviewedAt),
        },
    });
    if (changed.count === 0) {
        return { kind: "conflict", reason: "not_reviewable" };
    }
    const request = await prisma.musicRequest.findUnique({ where: { id } });
    if (!request) return { kind: "not_found" };
    recordMusicRequestAction("denied");
    log.info("Music request denied", { requestId: id, adminId });
    if (!isPlayRequest(request))
        await bestEffortDenialNotification(request, deniedReason);
    return { kind: "updated", request };
}
