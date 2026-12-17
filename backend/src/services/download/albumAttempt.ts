/** Guard provider work with the active album and its latest saved identity. */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";
import {
    withPrismaRetry,
    isRetryablePrismaError,
} from "../../utils/prismaRetry";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";

type Metadata = Record<string, unknown>;
type Patch = Metadata | ((metadata: Metadata) => Metadata);
type Changes = Pick<
    Prisma.DownloadJobUpdateManyMutationInput,
    "error" | "status" | "completedAt" | "cleared"
>;
type AlbumUpdate = { patch: Patch; changes: Changes; writeId: string };
type Snapshot = { targetMbid: string; metadata: Prisma.JsonValue };

/** A different worker owns the result. Do not start, fail or scan this attempt. */
export class AlbumAttemptEnded extends Error {}

/** A write failed without a confirmed provider outcome. Defer to queue recovery. */
export class AlbumPersistenceError extends Error {}

/** Persist a provider update only while the original transfer owns the job. */
export type SaveAlbumAttempt = (
    patch: Patch,
    changes?: Changes,
) => Promise<void>;

function sameTransfer(previous: Snapshot, latest: Snapshot): boolean {
    const prior = asPlainObject(previous.metadata);
    const next = asPlainObject(latest.metadata);
    return (
        previous.targetMbid === latest.targetMbid &&
        prior.currentSource === next.currentSource &&
        prior.youtubeAlbumJobId === next.youtubeAlbumJobId &&
        prior.youtubeAlbumBrowseId === next.youtubeAlbumBrowseId &&
        prior.tidalAlbumId === next.tidalAlbumId
    );
}

function activeAlbum(id: string, userId: string) {
    return {
        id,
        userId,
        type: "album",
        status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
    };
}

type Identity = ReturnType<typeof activeAlbum>;

function readAttempt(where: Identity) {
    return prisma.downloadJob.findUnique({
        where,
        select: { targetMbid: true, metadata: true },
    });
}

function updatedMetadata(snapshot: Snapshot, patch: Patch) {
    const current = asPlainObject(snapshot.metadata);
    const result =
        typeof patch === "function" ? patch(current) : { ...current, ...patch };
    return result as Prisma.JsonObject;
}

async function saveSnapshot(
    where: Identity,
    snapshot: Snapshot,
    update: AlbumUpdate,
) {
    const { patch, changes, writeId } = update;
    const metadata = {
        ...updatedMetadata(snapshot, patch),
        albumWriteId: writeId,
    };
    const result = await prisma.downloadJob.updateMany({
        where: {
            ...where,
            targetMbid: snapshot.targetMbid,
            metadata: { equals: snapshot.metadata ?? Prisma.AnyNull },
        },
        data: { ...changes, metadata },
    });
    return result.count === 1 ? { ...snapshot, metadata } : null;
}

async function readChangedSnapshot(where: Identity, targetMbid: string) {
    const { id, userId, type } = where;
    return prisma.downloadJob.findUnique({
        where: { id, userId, type, targetMbid },
        select: { status: true, targetMbid: true, metadata: true },
    });
}

type ChangedSnapshot = Snapshot & { status: string };

function isActive(snapshot: ChangedSnapshot): boolean {
    return ACTIVE_DOWNLOAD_JOB_STATUSES.some(
        (status) => status === snapshot.status,
    );
}

// A lost acknowledgement can follow a committed transition, including
// a terminal one. Only this write can authorize the next side effect.
function confirmed(snapshot: ChangedSnapshot, update: AlbumUpdate): boolean {
    if (asPlainObject(snapshot.metadata).albumWriteId !== update.writeId)
        return false;
    const status = update.changes.status;
    return status === undefined
        ? isActive(snapshot)
        : status === snapshot.status;
}

async function mergeChanges(
    where: Identity,
    current: Snapshot,
    update: AlbumUpdate,
) {
    let snapshot = current;
    // Re-read only after contention. A stop request or UI update may have
    // changed other metadata while the worker waited on the provider.
    for (let attempt = 0; attempt < 3; attempt++) {
        const saved = await saveSnapshot(where, snapshot, update);
        if (saved) return saved;
        const latest = await readChangedSnapshot(where, snapshot.targetMbid);
        if (!latest) throw new AlbumAttemptEnded();
        if (confirmed(latest, update)) return latest;
        if (!isActive(latest) || !sameTransfer(snapshot, latest))
            throw new AlbumAttemptEnded();
        snapshot = latest;
    }
    throw new AlbumPersistenceError("Concurrent album updates");
}

async function persistUpdate(
    where: Identity,
    current: Snapshot,
    update: AlbumUpdate,
) {
    try {
        return await withPrismaRetry(
            "albumProgress",
            () => mergeChanges(where, current, update),
            { attempts: 2 },
        );
    } catch (error) {
        if (!isRetryablePrismaError(error)) throw error;
        const latest = await readChangedSnapshot(where, current.targetMbid);
        if (latest && confirmed(latest, update)) return latest;
        throw error;
    }
}

/** Reset only the routed submission. A miss must never merge a newer attempt. */
export async function resetExpiredTidalSubmission(
    job: Snapshot & { id: string; userId: string },
): Promise<boolean> {
    const where = activeAlbum(job.id, job.userId);
    where.status.in = ["processing"];
    const saved = await saveSnapshot(where, job, {
        changes: { status: "pending" },
        patch: ({ tidalAlbumId, albumSubmittedAt, ...rest }) => rest,
        writeId: randomUUID(),
    });
    return saved !== null;
}

/** Open one worker-local writer. Compare the last saved JSON on every change. */
export async function openAlbumAttempt(id: string, userId: string) {
    const where = activeAlbum(id, userId);
    const initial = await readAttempt(where);
    if (!initial) return null;
    let current: Snapshot = initial;
    const save: SaveAlbumAttempt = async (patch, changes = {}) => {
        try {
            const update = { patch, changes, writeId: randomUUID() };
            current = await persistUpdate(where, current, update);
        } catch (error) {
            if (error instanceof AlbumAttemptEnded) throw error;
            throw new AlbumPersistenceError("Album update failed");
        }
    };
    return {
        targetMbid: initial.targetMbid,
        metadata: asPlainObject(initial.metadata),
        save,
    };
}
