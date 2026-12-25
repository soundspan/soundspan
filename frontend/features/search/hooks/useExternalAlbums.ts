import { useCallback, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useRemoteTrackAcquisition } from "@/features/library/hooks/useRemoteTrackAcquisition";
import { api, hasApiErrorStatus } from "@/lib/api";
import type { AlbumMatch } from "@/lib/api/metadata";
import {
    albumAcquisitionKind,
    type SongDownload,
} from "../externalAcquisition";

interface NamedAlbum {
    title: string;
    artist: string;
    kind?: string | null;
    /** The selected song, when the album comes from one. */
    track?: string;
}

const KNOWN_KINDS = new Set(["album", "ep", "single"]);
// A lookup takes seconds. A second click must not start a second download.
const adding = new Set<string>();

const songKey = (song: SongDownload): string =>
    song.kind === "download-tidal"
        ? `tidal:${song.tidalTrackId}`
        : `youtube:${song.videoId}`;

const albumKey = ({ artist, title, kind, track }: NamedAlbum): string =>
    JSON.stringify(["album", artist, title, kind, track]);

async function runOnce(
    running: Set<string>,
    key: string,
    run: () => Promise<void>,
): Promise<void> {
    if (running.has(key)) return;
    running.add(key);
    await run().finally(() => running.delete(key));
}

type FoundAlbum = AlbumMatch & NamedAlbum;

function describeLookupFailure(error: unknown): string {
    if (hasApiErrorStatus(error, 400))
        return "The title or the artist is too long to look up.";
    return hasApiErrorStatus(error, 404)
        ? "MusicBrainz has no certain match, so it cannot be requested or downloaded as an album."
        : "MusicBrainz did not answer. Try again in a moment.";
}

/** Look an album up in MusicBrainz and tell the listener when that fails. */
async function findAlbum(
    label: string,
    lookUp: () => Promise<FoundAlbum>,
): Promise<FoundAlbum | null> {
    const toastId = toast.loading(`Looking up "${label}"...`);
    try {
        const found = await lookUp();
        toast.dismiss(toastId);
        return found;
    } catch (error) {
        toast.error(`Could not find "${label}"`, {
            id: toastId,
            description: describeLookupFailure(error),
        });
        return null;
    }
}

async function matchAlbum(album: NamedAlbum): Promise<FoundAlbum> {
    const { artist, title } = album;
    const kind =
        album.kind && KNOWN_KINDS.has(album.kind) ? album.kind : undefined;
    return {
        artist,
        title,
        ...(await api.matchAlbum({ artist, title, kind, track: album.track })),
    };
}

/**
 * Open external albums and bring them into the library. MusicBrainz is asked
 * only when the listener selects an album or an action. A selection made for an
 * earlier search no longer opens.
 */
export function useExternalAlbums(search = "") {
    const router = useRouter();
    const { policy, acquire } = useRemoteTrackAcquisition();
    const kind = albumAcquisitionKind(policy);

    // A lookup takes seconds. Only the last selected album may still open, and
    // none after the listener has left the page or searched for something else.
    const selected = useRef<string | null>(null);
    const opening = useRef(new Set<string>());
    useEffect(
        () => () => {
            selected.current = null;
        },
        [search],
    );
    const openAlbum = useCallback(
        async (album: NamedAlbum) => {
            const key = albumKey(album);
            selected.current = key;
            await runOnce(opening.current, key, async () => {
                const found = await findAlbum(album.title, () =>
                    matchAlbum(album),
                );
                if (found && selected.current === key)
                    router.push(`/album/${found.rgMbid}`);
            });
        },
        [router],
    );

    const addFound = useCallback(
        async (found: FoundAlbum | null) => {
            if (!found || !kind) return;
            if (found.inLibrary) {
                toast.info(`"${found.title}" is already in the library`);
                return;
            }
            // Two songs can lead to the same album.
            await runOnce(adding, `group:${found.rgMbid}`, () =>
                acquire({
                    kind,
                    rgMbid: found.rgMbid,
                    albumTitle: found.title,
                    artistName: found.artist,
                }),
            );
        },
        [acquire, kind],
    );
    const addAlbum = useCallback(
        (album: NamedAlbum) =>
            runOnce(adding, albumKey(album), async () =>
                addFound(await findAlbum(album.title, () => matchAlbum(album))),
            ),
        [addFound],
    );
    const addSong = useCallback(
        (song: SongDownload, row: string) =>
            // The preferred service can answer between two clicks on one row.
            runOnce(adding, `row:${row}`, () =>
                runOnce(adding, songKey(song), () => acquire(song)),
            ),
        [acquire],
    );

    return useMemo(
        () => ({ policy, kind, addSong, openAlbum, addAlbum }),
        [policy, kind, addSong, openAlbum, addAlbum],
    );
}
