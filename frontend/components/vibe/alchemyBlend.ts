/**
 * alchemyBlend — PURE decisions for the alchemy tray: when a blend may run,
 * what the request holds and how a failure reads.
 *
 * No React, no DOM — unit-testable in isolation.
 */

import { vibeErrorMessage } from "@/lib/api/vibe";
import type { Ingredient, SeedPolarity } from "./vibeModeMachine";

const MIN_BLEND_INGREDIENTS = 2;
const BLEND_FALLBACK_ERROR = "Couldn't blend those tracks";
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

function missingTrackIds(error: object): string[] {
    const data = "data" in error ? error.data : null;
    if (!data || typeof data !== "object" || !("missingTrackIds" in data)) {
        return [];
    }
    const ids = data.missingTrackIds;
    return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [];
}

/**
 * Turn a failed blend into listener copy. The server names missing tracks by
 * id, so a 404 is rewritten with titles. Failures without an HTTP status carry
 * browser wording and use the fallback.
 */
export function blendErrorMessage(error: unknown, tracks: TitleSource): string {
    if (!(error instanceof Error) || !("status" in error)) {
        return BLEND_FALLBACK_ERROR;
    }
    if (error.status !== 404) {
        return vibeErrorMessage(error, BLEND_FALLBACK_ERROR);
    }
    const titles = missingTrackIds(error).map(
        (id) => `“${ingredientTitle(id, tracks)}”`,
    );
    return titles.length > 0
        ? `No vibe data yet for ${titles.join(", ")}. Remove what is missing, then blend again.`
        : BLEND_FALLBACK_ERROR;
}
