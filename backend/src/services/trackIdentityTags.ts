import type { ICommonMetadata } from "music-metadata";

type ParsedTrackIdentityMetadata = Readonly<{
    common: Readonly<Pick<ICommonMetadata, "mbRecordingId" | "isrcs">>;
}>;

/** Extracts normalized durable track identity keys from parsed audio metadata. */
export function extractTrackIdentityTags(
    metadata: ParsedTrackIdentityMetadata,
): { recordingMbid: string | null; isrc: string | null } {
    return {
        recordingMbid: metadata.common.mbRecordingId?.trim() || null,
        isrc: metadata.common.isrcs?.[0]?.trim() || null,
    };
}
