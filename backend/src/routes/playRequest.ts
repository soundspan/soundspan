import { z } from "zod";

/**
 * playRequest — pure request validation for `POST /api/plays` and
 * `POST /api/plays/:playId/complete`.
 *
 * No DB, no Express, no clock: the caller passes the current time.
 */

const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Track named by a play request, before it is matched to a stored track. */
export type PlayTrackRequest =
    | { source: "local"; trackId: string }
    | {
          source: "tidal";
          tidalTrackId: number;
          title: string;
          artist: string;
          album: string;
          duration: number;
      }
    | {
          source: "youtube";
          youtubeVideoId: string;
          title: string;
          artist: string;
          album: string;
          duration: number;
          thumbnailUrl?: string;
      };

/** Client identity of a play that the client reports at most once. */
export interface PlayIdentity {
    playId: string;
    /** Client time, already bounded and clamped. Null means "playing now". */
    playedAt: Date | null;
    completed: boolean;
}

export interface PlayRequest {
    track: PlayTrackRequest;
    /** Null for clients that report plays without an id. */
    identity: PlayIdentity | null;
}

export type PlayRequestResult =
    { ok: true; value: PlayRequest } | { ok: false; issues: z.ZodIssue[] };

const playIdSchema = z
    .string()
    .uuid()
    .transform((id) => id.toLowerCase());

const playFieldsSchema = z.object({
    trackId: z.string().optional(),
    tidalTrackId: z.number().int().positive().optional(),
    youtubeVideoId: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).optional(),
    artist: z.string().trim().min(1).optional(),
    album: z.string().trim().min(1).optional(),
    duration: z.number().int().nonnegative().optional(),
    thumbnailUrl: z.string().trim().min(1).optional(),
    playId: playIdSchema.optional(),
    playedAt: z.iso
        .datetime({ offset: true })
        .transform((value) => new Date(value))
        .optional(),
    completed: z.boolean().optional(),
});

type PlayFields = z.infer<typeof playFieldsSchema>;

function reject(ctx: z.RefinementCtx, path: string, message: string): never {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    return z.NEVER;
}

function toTrackRequest(
    data: PlayFields,
    ctx: z.RefinementCtx,
): PlayTrackRequest {
    const { trackId, tidalTrackId, youtubeVideoId } = data;
    const identifiers = [trackId, tidalTrackId, youtubeVideoId];
    if (identifiers.filter(Boolean).length !== 1) {
        return reject(ctx, "trackId", "Exactly one track identifier required");
    }
    if (trackId) return { source: "local", trackId };

    const { title, artist, album, duration, thumbnailUrl } = data;
    if (!title || !artist || !album || duration === undefined) {
        return reject(
            ctx,
            "title",
            "Remote play logging requires title, artist, album, and duration",
        );
    }
    const metadata = { title, artist, album, duration };
    if (tidalTrackId) return { source: "tidal", tidalTrackId, ...metadata };
    if (youtubeVideoId) {
        return { source: "youtube", youtubeVideoId, ...metadata, thumbnailUrl };
    }
    return z.NEVER;
}

function toPlayedAt(
    playedAt: Date | undefined,
    now: Date,
    ctx: z.RefinementCtx,
): Date | null {
    if (!playedAt) return null;
    const aheadMs = playedAt.getTime() - now.getTime();
    if (aheadMs > MAX_FUTURE_MS) {
        return reject(
            ctx,
            "playedAt",
            "playedAt must be at most 5 minutes in the future",
        );
    }
    if (aheadMs < -MAX_AGE_MS) {
        return reject(ctx, "playedAt", "playedAt must be at most 30 days old");
    }
    return aheadMs > 0 ? now : playedAt;
}

function toIdentity(
    data: PlayFields,
    now: Date,
    ctx: z.RefinementCtx,
): PlayIdentity | null {
    const { playId, playedAt, completed } = data;
    if (playId) {
        return {
            playId,
            playedAt: toPlayedAt(playedAt, now, ctx),
            completed: completed ?? false,
        };
    }
    if (playedAt) return reject(ctx, "playedAt", "playedAt requires playId");
    if (completed !== undefined) {
        return reject(ctx, "completed", "completed requires playId");
    }
    return null;
}

/** Validates an untrusted play body and normalizes its client time. */
export function parsePlayRequest(body: unknown, now: Date): PlayRequestResult {
    const parsed = playFieldsSchema
        .transform((data, ctx) => ({
            track: toTrackRequest(data, ctx),
            identity: toIdentity(data, now, ctx),
        }))
        .safeParse(body);
    return parsed.success
        ? { ok: true, value: parsed.data }
        : { ok: false, issues: parsed.error.issues };
}

/** Validates the play id in a path. Returns null when it is not a UUID. */
export function parsePlayId(value: unknown): string | null {
    const parsed = playIdSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
}
