import { config } from "../config";
import { prisma } from "../utils/db";
import type { PlaybackAvailability } from "./playbackBlock";
import { loadRemoteLibraryAccess } from "./remoteLibrary/providers";

/**
 * Loads the peers that can stream now. The conditions match
 * `routes/library/federationStreamPeer.ts`: an active peer with an address and
 * a token. `gt: ""` rejects both a missing and an empty value.
 */
export async function loadPlayablePeerIds(): Promise<ReadonlySet<string>> {
    if (!config.features.federation) return new Set();
    const peers = await prisma.federationPeer.findMany({
        where: {
            outboundStatus: "ACTIVE",
            baseUrl: { gt: "" },
            outboundToken: { gt: "" },
        },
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
