/**
 * alchemyBlend — PURE decisions for the alchemy tray: when a blend may run,
 * what the request holds and how a failure reads.
 *
 * No React, no DOM — unit-testable in isolation.
 */

import type { Ingredient, SeedPolarity } from "./vibeModeMachine";

const MIN_BLEND_INGREDIENTS = 2;
const BLEND_FALLBACK_ERROR = "Couldn't blend those tracks";
const UNNAMED_MISSING_ERROR =
    "One of these tracks has no vibe data yet. Remove one, then blend again.";
const UNKNOWN_TRACK_TITLE = "Unknown track";

type TitleSource = ReadonlyMap<string, { title: string }>;

/** Request values for one blend. `directions` is absent when all seeds attract. */
export interface BlendRequest {
    trackIds: string[];
    weights: number[];
    directions?: SeedPolarity[];
}

/** Title of a map track. A track that left the map never shows its raw id. */
export function ingredientTitle(id: string, tracks: TitleSource): string {
    return tracks.get(id)?.title ?? UNKNOWN_TRACK_TITLE;
}

/** Say what the ingredient list still needs before it can blend, or null. */
export function blendBlocker(
    ingredients: readonly Ingredient[],
): string | null {
    if (ingredients.length < MIN_BLEND_INGREDIENTS) {
        return `Add at least ${MIN_BLEND_INGREDIENTS} tracks to blend.`;
    }
    if (!ingredients.some((item) => item.polarity === "more")) {
        return "Set at least one track to More like.";
    }
    return null;
}

/** Build the request. Blends without a "less" seed omit `directions`. */
export function buildBlendRequest(
    ingredients: readonly Ingredient[],
): BlendRequest {
    const request: BlendRequest = {
        trackIds: ingredients.map((item) => item.id),
        weights: ingredients.map((item) => item.weight),
    };
    if (ingredients.some((item) => item.polarity === "less")) {
        request.directions = ingredients.map((item) => item.polarity);
    }
    return request;
}

/** Shown when a server ignored the "Less like" choices, as one that is being updated does. */
export const DIRECTIONS_IGNORED_ERROR =
    "The server could not apply Less like. It may be updating. Try again shortly.";

/**
 * Whether a response honors the requested directions. A server that does not
 * know them blends toward the "less" tracks and does not echo them.
 */
export function directionsApplied(
    requested: readonly SeedPolarity[] | undefined,
    echoed: readonly string[] | undefined,
): boolean {
    if (!requested) return true;
    return (
        echoed?.length === requested.length &&
        requested.every((direction, index) => direction === echoed[index])
    );
}

function errorData(error: object): Record<string, unknown> {
    const data = "data" in error ? error.data : null;
    return data && typeof data === "object"
        ? (data as Record<string, unknown>)
        : {};
}

function missingTrackIds(error: object): string[] {
    const ids = errorData(error).missingTrackIds;
    return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [];
}

/**
 * Turn a failed blend into listener copy. The server's message is shown as is,
 * except that missing embeddings are named by title instead of by id. A server
 * without `missingTrackIds` puts the id in its text, so that text is replaced.
 * Failures without an HTTP status carry browser wording and use the fallback.
 */
export function blendErrorMessage(error: unknown, tracks: TitleSource): string {
    if (!(error instanceof Error) || !("status" in error)) {
        return BLEND_FALLBACK_ERROR;
    }
    const titles = missingTrackIds(error).map(
        (id) => `“${ingredientTitle(id, tracks)}”`,
    );
    if (titles.length > 0) {
        return `No vibe data yet for ${titles.join(", ")}. Remove what is missing, then blend again.`;
    }
    const namesTrackById =
        error.status === 404 && errorData(error).code !== "FEATURE_DISABLED";
    return namesTrackById ? UNNAMED_MISSING_ERROR : error.message;
}
