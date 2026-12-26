/** Submit an album request, and approve it at once for users who skip the review. */
import type { MusicRequest } from "@prisma/client";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { findOwnedReleases } from "./listenerDiscovery/ownedReleases";
import {
    approveRequest,
    createRequest,
    type CreateMusicRequestInput,
    type DownloadDispatch,
    notifyAdminsOfSubmission,
} from "./musicRequestService";
import { findSaveOwner } from "./songSave/saveFacts";

const log = logger.child("MusicRequestSubmission");

/** A stored request, with the download that the caller must enqueue. */
export interface SubmittedRequest {
    request: MusicRequest;
    dispatch: DownloadDispatch | null;
}

async function skipsReview(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { requestAutoApprove: true },
    });
    return user?.requestAutoApprove === true;
}

/**
 * Whether the library or a peer seems to have the album under another id. The
 * duplicate checks compare ids only, so an administrator decides about these.
 */
async function isPossiblyOwned(request: MusicRequest): Promise<boolean> {
    const owned = await findOwnedReleases([
        {
            rgMbid: request.rgMbid,
            title: request.albumTitle,
            artistName: request.artistName,
            artistMbids: request.artistMbid ? [request.artistMbid] : [],
            primaryType: null,
        },
    ]);
    return owned.size > 0;
}

/** The request, when somebody reviewed or cancelled it in the meantime. */
async function findSettledRequest(
    requestId: string,
): Promise<SubmittedRequest | null> {
    const request = await prisma.musicRequest.findUnique({
        where: { id: requestId },
    });
    return request && request.status !== "pending"
        ? { request, dispatch: null }
        : null;
}

async function approveByPolicy(
    request: MusicRequest,
): Promise<SubmittedRequest | null> {
    if (!(await skipsReview(request.userId))) return null;
    if (await isPossiblyOwned(request)) return null;
    const ownerId = await findSaveOwner(null);
    if (!ownerId) return null;
    const approval = await approveRequest(ownerId, request.id, {
        automatic: true,
    });
    if (approval.kind === "updated") return approval;
    log.info("Automatic approval did not apply", {
        requestId: request.id,
        outcome: approval.kind,
    });
    return findSettledRequest(request.id);
}

/** Null leaves the request pending, so that an administrator decides about it. */
async function tryApproveByPolicy(
    request: MusicRequest,
): Promise<SubmittedRequest | null> {
    try {
        return await approveByPolicy(request);
    } catch (error) {
        log.error("Automatic request approval failed", {
            requestId: request.id,
            error,
        });
        return null;
    }
}

/**
 * Submit an album request. The requester's stored policy alone decides whether
 * it skips the review. Every other request notifies the administrators.
 */
export async function submitRequest(
    userId: string,
    input: CreateMusicRequestInput,
): Promise<SubmittedRequest> {
    const request = await createRequest(userId, input);
    const approved = await tryApproveByPolicy(request);
    if (approved) {
        return { request: approved.request, dispatch: approved.dispatch };
    }
    await notifyAdminsOfSubmission(request);
    return { request, dispatch: null };
}
