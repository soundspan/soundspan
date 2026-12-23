import type { Track } from "../audio-state-context";
import { type ApiClientConstructor, toSearchParams } from "./core";
import { isRadioTrack } from "./library";
import { isApiRecord } from "./responseFields";

/** Genre reads and previews scan the library, so allow more than the default. */
const LIBRARY_SCAN_TIMEOUT_MS = 30_000;

const SETUP_STATUSES = ["PENDING", "COMPLETED", "SKIPPED"] as const;

/** Setup state. Null means the account is never prompted. */
export type ListeningSetupStatus = (typeof SETUP_STATUSES)[number] | null;

/** A saved artist. `artistId` is null while the artist is unavailable. */
export interface SavedArtistChoice {
    preferenceId: string;
    artistId: string | null;
    name: string;
    available: boolean;
}

/** A saved genre and its display label. */
export interface SavedGenreChoice {
    genre: string;
    label: string;
}

/** The signed-in listener's setup state and saved choices. */
export interface ListeningPreferences {
    status: ListeningSetupStatus;
    artists: SavedArtistChoice[];
    genres: SavedGenreChoice[];
}

/** Choices sent to save or preview. */
export interface ListeningChoicesInput {
    artists: ({ artistId: string } | { preferenceId: string })[];
    genres: string[];
}

/** One artist or genre offered by a picker. */
export interface ListeningOption {
    /** The artist id or the case-folded genre. */
    value: string;
    label: string;
    /** False when only a federated peer has the music. */
    local: boolean;
}

/** One picker page. */
export interface ListeningOptionPage {
    items: ListeningOption[];
    nextCursor: string | null;
}

function isStatus(value: unknown): value is ListeningSetupStatus {
    return value === null || SETUP_STATUSES.some((status) => status === value);
}

function isSavedArtist(value: unknown): value is SavedArtistChoice {
    return (
        isApiRecord(value) &&
        typeof value.preferenceId === "string" &&
        (value.artistId === null || typeof value.artistId === "string") &&
        typeof value.name === "string" &&
        typeof value.available === "boolean"
    );
}

function isSavedGenre(value: unknown): value is SavedGenreChoice {
    return (
        isApiRecord(value) &&
        typeof value.genre === "string" &&
        typeof value.label === "string"
    );
}

function parsePreferences(value: unknown): ListeningPreferences {
    if (
        !isApiRecord(value) ||
        !isStatus(value.status) ||
        !Array.isArray(value.artists) ||
        !value.artists.every(isSavedArtist) ||
        !Array.isArray(value.genres) ||
        !value.genres.every(isSavedGenre)
    ) {
        throw new Error("Invalid listening preferences response");
    }
    return {
        status: value.status,
        artists: value.artists,
        genres: value.genres,
    };
}

function parseOptionPage(
    value: unknown,
    fields: { value: string; label: string },
): ListeningOptionPage {
    if (
        !isApiRecord(value) ||
        !Array.isArray(value.items) ||
        !(value.nextCursor === null || typeof value.nextCursor === "string")
    ) {
        throw new Error("Invalid listening choices response");
    }
    const items = value.items.map((item: unknown): ListeningOption => {
        const id = isApiRecord(item) ? item[fields.value] : undefined;
        const label = isApiRecord(item) ? item[fields.label] : undefined;
        if (typeof id !== "string" || typeof label !== "string") {
            throw new Error("Invalid listening choices response");
        }
        return {
            value: id,
            label,
            local: isApiRecord(item) && item.local === true,
        };
    });
    return { items, nextCursor: value.nextCursor };
}

/** Add listening-preference operations to an API client base class. */
export function WithListeningPreferences<TBase extends ApiClientConstructor>(
    Base: TBase,
) {
    abstract class ListeningPreferencesApi extends Base {
        async getListeningPreferences(
            signal?: AbortSignal,
        ): Promise<ListeningPreferences> {
            return parsePreferences(
                await this.request<unknown>("/listening-preferences", {
                    signal,
                }),
            );
        }

        async saveListeningPreferences(
            choices: ListeningChoicesInput,
        ): Promise<ListeningPreferences> {
            return parsePreferences(
                await this.request<unknown>("/listening-preferences", {
                    method: "PUT",
                    body: JSON.stringify(choices),
                    timeoutMs: LIBRARY_SCAN_TIMEOUT_MS,
                }),
            );
        }

        async skipListeningPreferences(): Promise<void> {
            await this.request<unknown>("/listening-preferences/skip", {
                method: "POST",
            });
        }

        async resetListeningPreferences(): Promise<void> {
            await this.request<unknown>("/listening-preferences", {
                method: "DELETE",
            });
        }

        async getListeningOptions(
            kind: "artists" | "genres",
            page: { q: string; cursor?: string },
            signal?: AbortSignal,
        ): Promise<ListeningOptionPage> {
            const params = toSearchParams({
                q: page.q || undefined,
                cursor: page.cursor,
            });
            const response = await this.request<unknown>(
                `/listening-preferences/${kind}?${params.toString()}`,
                { signal, timeoutMs: LIBRARY_SCAN_TIMEOUT_MS },
            );
            return parseOptionPage(
                response,
                kind === "artists"
                    ? { value: "artistId", label: "name" }
                    : { value: "genre", label: "label" },
            );
        }

        async previewListeningChoices(
            choices: ListeningChoicesInput,
        ): Promise<Track[]> {
            const response = await this.request<unknown>(
                "/listening-preferences/preview",
                {
                    method: "POST",
                    body: JSON.stringify(choices),
                    timeoutMs: LIBRARY_SCAN_TIMEOUT_MS,
                },
            );
            if (!isApiRecord(response) || !Array.isArray(response.tracks)) {
                throw new Error("Invalid preview response");
            }
            return response.tracks.filter(isRadioTrack);
        }
    }
    return ListeningPreferencesApi;
}
