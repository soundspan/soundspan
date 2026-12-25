/**
 * Lists the forms in which library rows can carry a MusicBrainz id. File tags
 * can write it in upper case, and rows of peers can encode it. For the way back,
 * `decodeFederationIdentity` reads the encoded form.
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
