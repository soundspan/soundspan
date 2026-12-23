/** Pure draft rules for the listening preferences editor. */
import type {
    ListeningChoicesInput,
    ListeningOption,
    ListeningPreferences,
} from "@/lib/api/listeningPreferences";

/** Most artists, and most genres, one listener can save. */
export const MAX_CHOICES_PER_KIND = 20;

/** The two kinds of choice. */
export type ChoiceKind = "artists" | "genres";

/** One picked artist or genre. */
export interface DraftChoice {
    /** Artist id or genre. Null for a saved artist that is unavailable. */
    value: string | null;
    /** Saved row id. Absent for a pick that was never saved. */
    preferenceId?: string;
    label: string;
    available: boolean;
}

/** Unsaved picks. */
export type TasteDraft = Record<ChoiceKind, DraftChoice[]>;

/** Stable identity of a pick within its kind. */
export function choiceKey(choice: DraftChoice): string {
    return choice.value ?? `saved:${choice.preferenceId}`;
}

/** Start a draft from the saved choices. */
export function draftFromSaved(saved: ListeningPreferences): TasteDraft {
    return {
        artists: saved.artists.map((artist) => ({
            value: artist.artistId,
            preferenceId: artist.preferenceId,
            label: artist.name,
            available: artist.available,
        })),
        genres: saved.genres.map(({ genre, label }) => ({
            value: genre,
            label,
            available: true,
        })),
    };
}

/** Whether another pick of this kind fits. */
export function hasRoom(draft: TasteDraft, kind: ChoiceKind): boolean {
    return draft[kind].length < MAX_CHOICES_PER_KIND;
}

/** Remove one pick. */
export function removeChoice(
    draft: TasteDraft,
    kind: ChoiceKind,
    key: string,
): TasteDraft {
    return {
        ...draft,
        [kind]: draft[kind].filter((choice) => choiceKey(choice) !== key),
    };
}

/** Add an option, or remove it when it is already picked. */
export function toggleOption(
    draft: TasteDraft,
    kind: ChoiceKind,
    option: ListeningOption,
): TasteDraft {
    if (draft[kind].some((choice) => choice.value === option.value)) {
        return removeChoice(draft, kind, option.value);
    }
    if (!hasRoom(draft, kind)) return draft;
    const choice = {
        value: option.value,
        label: option.label,
        available: true,
    };
    return { ...draft, [kind]: [...draft[kind], choice] };
}

/** Whether the draft has no pick at all. */
export function isEmptyDraft(draft: TasteDraft): boolean {
    return draft.artists.length + draft.genres.length === 0;
}

/**
 * Convert the draft to the request body. A saved artist is sent by its saved
 * row, so it is kept even if the artist left the library since it was loaded.
 */
export function toChoicesInput(draft: TasteDraft): ListeningChoicesInput {
    return {
        artists: draft.artists.map((choice) =>
            choice.preferenceId === undefined
                ? { artistId: choice.value ?? "" }
                : { preferenceId: choice.preferenceId },
        ),
        genres: draft.genres.flatMap((choice) => choice.value ?? []),
    };
}

function rejectedValues(data: Record<string, unknown>): Set<unknown> {
    return new Set(
        [data.artistIds, data.preferenceIds, data.genres].flatMap((values) =>
            Array.isArray(values) ? values : [],
        ),
    );
}

/** Mark the picks that a rejected save named as unavailable. */
export function markRejected(
    draft: TasteDraft,
    data: Record<string, unknown>,
): TasteDraft {
    const rejected = rejectedValues(data);
    const mark = (choice: DraftChoice) =>
        rejected.has(choice.preferenceId ?? choice.value)
            ? { ...choice, available: false }
            : choice;
    return {
        artists: draft.artists.map(mark),
        genres: draft.genres.map(mark),
    };
}

function countLabel(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Spoken and visible summary of the picks. */
export function draftSummary(draft: TasteDraft): string {
    const artists = countLabel(draft.artists.length, "artist");
    const genres = countLabel(draft.genres.length, "genre");
    return `${artists} and ${genres} selected`;
}
