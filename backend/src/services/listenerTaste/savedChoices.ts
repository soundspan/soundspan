import { prisma } from "../../utils/db";
import type { RadioSelectionClient } from "../libraryRadioGenreCandidates";

const byPosition = { position: "asc" } as const;

/** Read the listener's saved artist rows in their order. */
export function readSavedArtists(client: RadioSelectionClient, userId: string) {
    return client.listenerArtistPreference.findMany({
        where: { userId },
        orderBy: byPosition,
    });
}

/** Read the listener's saved genre rows in their order. */
export function readSavedGenres(client: RadioSelectionClient, userId: string) {
    return client.listenerGenrePreference.findMany({
        where: { userId },
        orderBy: byPosition,
    });
}

async function readEach(client: RadioSelectionClient, userId: string) {
    const [profile, artists, genres] = await Promise.all([
        client.listenerTasteProfile.findUnique({ where: { userId } }),
        readSavedArtists(client, userId),
        readSavedGenres(client, userId),
    ]);
    return { profile, artists, genres };
}

/**
 * Read the setup profile and both collections together. The shared client reads
 * one snapshot, so a concurrent save cannot mix old and new choices. A caller's
 * transaction is used as it is.
 */
export function readSavedChoices(client: RadioSelectionClient, userId: string) {
    if (client !== prisma) return readEach(client, userId);
    return prisma.$transaction((tx) => readEach(tx, userId), {
        isolationLevel: "RepeatableRead",
    });
}
