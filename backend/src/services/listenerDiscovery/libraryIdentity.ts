/**
 * Lists the forms in which library rows can carry an id. File tags can write a
 * MusicBrainz id in upper case and an ISRC with hyphens. Rows of peers can encode
 * a MusicBrainz id, which `decodeFederationIdentity` reads.
 */
import { prisma } from "../../utils/db";

/** The federation jobs serve no more peers either. */
const MAX_PEERS = 500;

/** Both spellings of each id, because the database compares exactly. */
export const inBothCases = (ids: readonly string[]): string[] => [
    ...new Set(ids.flatMap((id) => [id, id.toUpperCase()])),
];

/** The encoded form of each id for each peer. */
export async function encodeForPeers(ids: readonly string[]) {
    const peers = await prisma.federationPeer.findMany({
        select: { id: true },
        take: MAX_PEERS,
    });
    const encoded = ids.map((id) => Buffer.from(id).toString("base64url"));
    return peers.flatMap(({ id }) =>
        encoded.map((value) => `federation:${id}:${value}`),
    );
}

/** The plain form of an ISRC. File tags can use hyphens and lower case. */
export const plainIsrc = (isrc: string): string =>
    isrc.replace(/[^a-z0-9]/gi, "").toUpperCase();

/** The usual spellings of each plain ISRC, because tags are stored as written. */
export const isrcSpellings = (isrcs: readonly string[]): string[] =>
    isrcs.flatMap((isrc) => {
        const hyphenated = isrc.replace(
            /^(.{2})(.{3})(.{2})(.{5})$/,
            "$1-$2-$3-$4",
        );
        return [isrc, hyphenated].flatMap((text) => [text, text.toLowerCase()]);
    });
