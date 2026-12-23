/**
 * Stores one listener's private taste choices and prompt status. Saved choices
 * are read only for that listener. They never reach presence, social features,
 * federation, settings payloads, logs or metrics.
 */
import type { ListenerTasteStatus, Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import type { RadioSelectionClient } from "../libraryRadioGenreCandidates";
import { findCatalogGenres } from "./genreCatalog";
import {
    loadArtistsForSavedRows,
    loadPlayableArtists,
} from "./playableArtists";
import {
    planArtistRows,
    planGenreRows,
    type ArtistChoiceInput,
    type PlannedArtistRow,
    type PlannedGenreRow,
    type RejectedChoices,
} from "./preferencePlan";
import { normalizeGenre, resolveSavedArtists } from "./tastePolicy";

/** A saved artist as its listener sees it. */
export interface SavedArtistView {
    preferenceId: string;
    /** The playable artist, or null while the artist is unavailable. */
    artistId: string | null;
    name: string;
    available: boolean;
}

/** The listener's prompt status and saved choices. */
export interface ListeningPreferences {
    /** Null for an account that was never prompted. */
    status: ListenerTasteStatus | null;
    artists: SavedArtistView[];
    genres: { genre: string; label: string }[];
}

/** Validated choices that replace everything saved before. */
export interface ListeningPreferencesInput {
    artists: ArtistChoiceInput[];
    genres: string[];
}

/** Raised when a new choice is no longer in the visible library. */
export class UnavailableChoicesError extends Error {
    constructor(readonly rejected: RejectedChoices) {
        super("Some choices are no longer in the library");
        this.name = "UnavailableChoicesError";
    }
}

const byPosition = { position: "asc" } as const;

function readSavedArtists(client: RadioSelectionClient, userId: string) {
    return client.listenerArtistPreference.findMany({
        where: { userId },
        orderBy: byPosition,
    });
}

function readSavedGenres(client: RadioSelectionClient, userId: string) {
    return client.listenerGenrePreference.findMany({
        where: { userId },
        orderBy: byPosition,
    });
}

/** Read the listener's status and choices, matched to the current library. */
export async function getListeningPreferences(
    userId: string,
): Promise<ListeningPreferences> {
    // One snapshot, so a concurrent save cannot mix old and new choices.
    const [profile, rows, genres] = await prisma.$transaction(
        [
            prisma.listenerTasteProfile.findUnique({ where: { userId } }),
            readSavedArtists(prisma, userId),
            readSavedGenres(prisma, userId),
        ],
        { isolationLevel: "RepeatableRead" },
    );
    const playable = await loadArtistsForSavedRows(prisma, rows);
    return {
        status: profile?.status ?? null,
        artists: resolveSavedArtists(rows, playable).map(({ row, artist }) => ({
            preferenceId: row.id,
            artistId: artist?.id ?? null,
            name: artist?.displayName ?? artist?.name ?? row.artistName,
            available: artist !== null,
        })),
        genres: genres.map(({ genre, label }) => ({ genre, label })),
    };
}

function setStatus(
    tx: Prisma.TransactionClient,
    userId: string,
    status: ListenerTasteStatus,
) {
    return tx.listenerTasteProfile.upsert({
        where: { userId },
        create: { userId, status },
        update: { status },
    });
}

async function deleteChoices(tx: Prisma.TransactionClient, userId: string) {
    await tx.listenerArtistPreference.deleteMany({ where: { userId } });
    await tx.listenerGenrePreference.deleteMany({ where: { userId } });
}

async function insertChoices(
    tx: Prisma.TransactionClient,
    userId: string,
    artists: PlannedArtistRow[],
    genres: PlannedGenreRow[],
) {
    await tx.listenerArtistPreference.createMany({
        data: artists.map((row, position) => ({ ...row, userId, position })),
    });
    await tx.listenerGenrePreference.createMany({
        data: genres.map((row, position) => ({ ...row, userId, position })),
    });
}

/**
 * Replace every saved choice and mark the setup complete. Unavailable saved
 * artists survive while the listener keeps sending them.
 */
export async function saveListeningPreferences(
    userId: string,
    input: ListeningPreferencesInput,
): Promise<ListeningPreferences> {
    const catalog = await findCatalogGenres(input.genres.map(normalizeGenre));
    await prisma.$transaction(async (tx) => {
        // Writing the profile first locks it, so concurrent saves take turns.
        await setStatus(tx, userId, "COMPLETED");
        const saved = await readSavedArtists(tx, userId);
        const savedGenres = await readSavedGenres(tx, userId);
        const playable = [
            ...(await loadArtistsForSavedRows(tx, saved)),
            ...(await loadPlayableArtists(
                tx,
                input.artists.flatMap((choice) => choice.artistId ?? []),
            )),
        ];
        const artists = planArtistRows(input.artists, saved, playable);
        const genres = planGenreRows(input.genres, savedGenres, catalog);
        const rejected = { ...artists.rejected, genres: genres.rejected };
        if (Object.values(rejected).some((values) => values.length > 0)) {
            throw new UnavailableChoicesError(rejected);
        }
        await deleteChoices(tx, userId);
        await insertChoices(tx, userId, artists.rows, genres.rows);
    });
    return getListeningPreferences(userId);
}

/** Dismiss the prompt. A completed or never-prompted listener is unchanged. */
export async function skipListeningPreferences(userId: string): Promise<void> {
    await prisma.listenerTasteProfile.updateMany({
        where: { userId, status: "PENDING" },
        data: { status: "SKIPPED" },
    });
}

/** Clear every choice and leave the listener unprompted. */
export async function resetListeningPreferences(userId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await setStatus(tx, userId, "SKIPPED");
        await deleteChoices(tx, userId);
    });
}
