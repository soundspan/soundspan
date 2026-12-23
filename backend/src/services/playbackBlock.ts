import type { ConnectedRemoteProviders } from "./remoteLibrary/types";

/** Why a stored track cannot be played right now. */
export type PlaybackBlock =
    "track_removed" | "peer_offline" | "provider_disconnected";

/** Client messages for tracks that cannot be played right now. */
export const PLAYBACK_BLOCK_MESSAGES: Record<PlaybackBlock, string> = {
    track_removed:
        "Playback is unavailable because this track was removed from the library.",
    peer_offline:
        "Playback is unavailable while the server that shares this track is offline.",
    provider_disconnected:
        "Playback is unavailable because its streaming service is not connected.",
};

/** What one listener can stream besides local files. */
export interface PlaybackAvailability {
    providers: ConnectedRemoteProviders;
    playablePeerIds: ReadonlySet<string>;
}

/** Tells whether a peer's copy can be streamed now. */
export function isPeerTrackPlayable(
    { peerId, remoteId }: { peerId: string | null; remoteId: string | null },
    playablePeerIds: ReadonlySet<string>,
): boolean {
    return peerId !== null && remoteId !== null && playablePeerIds.has(peerId);
}

/** Tells whether a listener lacks the service that a provider track needs. */
export function providerBlock(
    provider: keyof ConnectedRemoteProviders,
    { providers }: Pick<PlaybackAvailability, "providers">,
): PlaybackBlock | null {
    return providers[provider] ? null : "provider_disconnected";
}
