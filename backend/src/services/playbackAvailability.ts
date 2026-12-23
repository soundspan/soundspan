import { config } from "../config";
import { prisma } from "../utils/db";
import { STREAMABLE_PEER_WHERE } from "../utils/librarySorting";
import type { PlaybackAvailability } from "./playbackBlock";
import { loadRemoteLibraryAccess } from "./remoteLibrary/providers";

/** Loads the ids of the peers that can stream now. */
export async function loadPlayablePeerIds(): Promise<ReadonlySet<string>> {
    if (!config.features.federation) return new Set();
    const peers = await prisma.federationPeer.findMany({
        where: STREAMABLE_PEER_WHERE,
        select: { id: true },
    });
    return new Set(peers.map(({ id }) => id));
}

/** Loads a listener's providers and the playable peers, once per request. */
export async function loadPlaybackAvailability(
    userId: string,
): Promise<PlaybackAvailability> {
    const [{ providers }, playablePeerIds] = await Promise.all([
        loadRemoteLibraryAccess(userId),
        loadPlayablePeerIds(),
    ]);
    return { providers, playablePeerIds };
}
