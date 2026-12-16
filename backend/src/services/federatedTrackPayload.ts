import { withNumericFileSize } from "../utils/recordingBytes";

interface FederatedPayloadPeer {
    id: string;
    name: string;
    outboundStatus: string | null;
}

/** Format the size for playback and add peer provenance when available. */
export function withFederatedTrackPlayback<
    Track extends { origin: string; fileSize: bigint | number },
>(track: Track, peer: FederatedPayloadPeer | null) {
    const payload = withNumericFileSize(track);
    if (track.origin !== "FEDERATED" || !peer) return payload;
    return {
        ...payload,
        source: "federated" as const,
        streamSource: "peer" as const,
        peer: {
            id: peer.id,
            name: peer.name,
            online: peer.outboundStatus === "ACTIVE",
        },
    };
}
