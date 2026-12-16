import { prisma } from "../utils/db";
import type { ImportJob, Prisma } from "@prisma/client";
import type { PlaylistPreview } from "./playlistImportPreview";

/**
 * Lifecycle statuses used by generic import jobs.
 */
export type ImportJobLifecycleStatus =
    | "pending"
    | "resolving"
    | "creating_playlist"
    | "completed"
    | "failed"
    | "cancelled"
    | "cancelling";

/**
 * Summary counts persisted with each generic import job.
 */
export type ImportJobSummary = PlaylistPreview["summary"];

/**
 * Payload used when creating a new generic import job.
 */
export interface CreateImportJobInput {
    userId: string;
    sourceType: string;
    sourceId: string;
    sourceUrl: string;
    playlistName: string;
    requestedPlaylistName?: string;
    status?: ImportJobLifecycleStatus;
    progress?: number;
    summary: ImportJobSummary;
    resolvedTracks?: Prisma.InputJsonValue;
}

/** The import job and its last worker update, shared by all guarded writes. */
export type ImportPreviewRevision = Pick<ImportJob, "id" | "updatedAt">;

/** A different worker settled this job or replaced its preview. */
export class ImportSupersededError extends Error {}

const CANCEL_ATTEMPTS = 3;
const RUNNABLE = ["pending", "resolving", "creating_playlist"] as const;

/** Recovery, cancellation and duplicate detection must agree even on older rows with stale progress. */
export const ACTIVE_IMPORT_JOBS = {
    createdPlaylistId: null,
    status: { in: [...RUNNABLE, "cancelling"] },
} satisfies Prisma.ImportJobWhereInput;

function buildNormalizedSource(sourceType: string, sourceId: string) {
    return `${sourceType.trim().toLowerCase()}:${sourceId.trim()}`;
}

// Prisma timestamps have millisecond precision. Even same-tick retries need distinct revisions.
function nextRevision(previous: Date) {
    return new Date(Math.max(Date.now(), previous.getTime() + 1));
}

class ImportJobStore {
    /** Persist a provider-neutral import with the same source key used on lookup. */
    async createJob(input: CreateImportJobInput): Promise<ImportJob> {
        return prisma.importJob.create({
            data: {
                userId: input.userId,
                sourceType: input.sourceType,
                sourceId: input.sourceId,
                sourceUrl: input.sourceUrl,
                playlistName: input.playlistName,
                summary: input.summary,
                resolvedTracks: input.resolvedTracks,
                normalizedSource: buildNormalizedSource(
                    input.sourceType,
                    input.sourceId,
                ),
                requestedPlaylistName: input.requestedPlaylistName ?? null,
                status: input.status ?? "pending",
                progress: input.progress ?? 0,
                createdPlaylistId: null,
                error: null,
            },
        });
    }

    /** Start resolution or resume an interrupted creation without loading the track list. */
    async startResolution(id: string) {
        const job = await prisma.importJob.findFirst({
            where: {
                id,
                ...ACTIVE_IMPORT_JOBS,
            },
            select: {
                id: true,
                status: true,
                updatedAt: true,
                userId: true,
                sourceUrl: true,
                requestedPlaylistName: true,
            },
        });
        if (!job) return null;
        if (job.status === "cancelling") {
            await this.finishCancellation(id, job.updatedAt);
            return null;
        }
        const updatedAt = nextRevision(job.updatedAt);
        const result = await prisma.importJob.updateMany({
            where: {
                id,
                status: job.status,
                updatedAt: job.updatedAt,
            },
            data: {
                updatedAt,
                ...(job.status === "pending"
                    ? { status: "resolving", progress: 20 }
                    : {}),
            },
        });
        if (!result.count) {
            await this.finishCancellation(id, job.updatedAt);
            return null;
        }
        return {
            id,
            updatedAt,
            userId: job.userId,
            sourceUrl: job.sourceUrl,
            requestedPlaylistName: job.requestedPlaylistName,
        };
    }

    /** Publish progress and capture the version of the selected tracks. */
    async stagePlaylist(
        attempt: ImportPreviewRevision,
        preview: PlaylistPreview,
    ): Promise<ImportPreviewRevision | null> {
        const updatedAt = nextRevision(attempt.updatedAt);
        const result = await prisma.importJob.updateMany({
            where: {
                id: attempt.id,
                updatedAt: attempt.updatedAt,
                status: { in: ["resolving", "creating_playlist"] },
            },
            data: {
                status: "creating_playlist",
                progress: 70,
                summary: preview.summary,
                resolvedTracks: preview.resolved,
                updatedAt,
            },
        });
        if (!result.count) {
            await this.finishCancellation(attempt.id, attempt.updatedAt);
            return null;
        }
        return { id: attempt.id, updatedAt };
    }

    /** Complete inside the playlist transaction so a losing attempt rolls back its items. */
    async completePlaylist(
        tx: Prisma.TransactionClient,
        revision: ImportPreviewRevision,
        userId: string,
        playlistId: string,
    ): Promise<void> {
        const where = {
            id: revision.id,
            updatedAt: revision.updatedAt,
            userId,
        };
        const data = {
            status: "completed",
            progress: 100,
            createdPlaylistId: playlistId,
        };
        const committed = await tx.importJob.updateMany({
            where: { ...where, status: "creating_playlist" },
            data: { ...data, error: null },
        });
        if (committed.count === 1) return;
        const late = await tx.importJob.updateMany({
            where: { ...where, status: "cancelling" },
            data: {
                ...data,
                error: "Cancellation requested after playlist creation completed",
            },
        });
        if (!late.count) {
            throw new ImportSupersededError(
                "Import already settled or preview superseded",
            );
        }
    }

    /** Limit cancellation to an active import owned by this listener. */
    async requestCancellation(
        id: string,
        userId: string,
    ): Promise<ImportJob | null> {
        const where = {
            id,
            userId,
            ...ACTIVE_IMPORT_JOBS,
        };
        // A worker can move from pending to resolving to creating during this request.
        for (let attempt = 0; attempt < CANCEL_ATTEMPTS; attempt++) {
            const current = await prisma.importJob.findFirst({
                where,
                select: { updatedAt: true },
            });
            if (!current) return null;
            // A cancellation request belongs to the active attempt. Only the worker advances its revision.
            const rows = await prisma.importJob.updateManyAndReturn({
                where: { ...where, updatedAt: current.updatedAt },
                data: {
                    status: "cancelling",
                    error: "Cancelled by user",
                    updatedAt: current.updatedAt,
                },
            });
            const job = rows.at(0);
            if (job) return job;
        }
        return null;
    }

    private async finishCancellation(
        id: string,
        updatedAt?: Date,
    ): Promise<void> {
        await prisma.importJob.updateMany({
            where: {
                id,
                updatedAt,
                status: "cancelling",
                createdPlaylistId: null,
            },
            data: { status: "cancelled", progress: 100 },
        });
    }

    /** Only terminal Bull events may finalize an abandoned job without a worker revision. */
    async failJob(
        id: string,
        error: string,
        updatedAt?: Date,
    ): Promise<boolean> {
        const result = await prisma.importJob.updateMany({
            where: {
                id,
                updatedAt,
                status: { in: [...RUNNABLE] },
                createdPlaylistId: null,
            },
            data: { status: "failed", progress: 100, error },
        });
        if (!result.count) await this.finishCancellation(id, updatedAt);
        return result.count === 1;
    }

    /** Retrieve one persisted import. */
    async getJob(id: string): Promise<ImportJob | null> {
        return prisma.importJob.findUnique({ where: { id } });
    }

    /** List the listener's most recent jobs first. */
    async listJobsForUser(userId: string, limit = 25): Promise<ImportJob[]> {
        return prisma.importJob.findMany({
            where: { userId },
            orderBy: { updatedAt: "desc" },
            take: limit,
        });
    }

    /** Find the newest active import for the listener and source. */
    async findActiveJobForSource(
        userId: string,
        sourceType: string,
        sourceId: string,
    ): Promise<ImportJob | null> {
        return prisma.importJob.findFirst({
            where: {
                userId,
                normalizedSource: buildNormalizedSource(sourceType, sourceId),
                ...ACTIVE_IMPORT_JOBS,
            },
            orderBy: { updatedAt: "desc" },
        });
    }
}

/** Shared import job store for the universal import flow. */
export const importJobStore = new ImportJobStore();
