import { useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useRemoteTrackAcquisition } from "@/features/library/hooks/useRemoteTrackAcquisition";
import { api, hasApiErrorStatus } from "@/lib/api";
import type { AlbumMatch } from "@/lib/api/metadata";
import {
    albumAcquisitionKind,
    type SongDownload,
} from "../externalAcquisition";
import { isSameVersion } from "../songIdentity";
import type { DiscoverResult } from "../types";

interface NamedAlbum {
    title: string;
    artist: string;
    kind?: string | null;
}

/** The song names a version, and MusicBrainz lookups by song find the original. */
class UncertainAlbumError extends Error {}

const KNOWN_KINDS = new Set(["album", "ep", "single"]);
// A lookup takes seconds. A second click must not start a second download.
const running = new Set<string>();

async function runOnce(key: string, run: () => Promise<void>): Promise<void> {
    if (running.has(key)) return;
    running.add(key);
    await run().finally(() => running.delete(key));
}

type FoundAlbum = AlbumMatch & NamedAlbum;

function describeLookupFailure(error: unknown): string {
    return error instanceof UncertainAlbumError || hasApiErrorStatus(error, 404)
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
        ...(await api.matchAlbum({ artist, title, kind })),
    };
}

// Last.fm songs name no album, so MusicBrainz has to find the album by song.
async function matchSongAlbum(track: DiscoverResult): Promise<FoundAlbum> {
    const artist = track.artist ?? "";
    if (track.album) return matchAlbum({ artist, title: track.album });
    if (!isSameVersion(track.name, "")) throw new UncertainAlbumError();
    const { albumTitle } = await api.getTrackAlbum(artist, track.name);
    return matchAlbum({ artist, title: albumTitle });
}

/**
 * Open external albums and bring them into the library. MusicBrainz is asked
 * only when the listener selects an album or an action.
 */
export function useExternalAlbums() {
    const router = useRouter();
    const { policy, acquire } = useRemoteTrackAcquisition();
    const kind = albumAcquisitionKind(policy);

    const openAlbum = useCallback(
        async (album: NamedAlbum) => {
            const found = await findAlbum(album.title, () => matchAlbum(album));
            if (found) router.push(`/album/${found.rgMbid}`);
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
            await acquire({
                kind,
                rgMbid: found.rgMbid,
                albumTitle: found.title,
                artistName: found.artist,
            });
        },
        [acquire, kind],
    );
    const addAlbum = useCallback(
        (album: NamedAlbum) =>
            runOnce(`album:${album.artist}:${album.title}`, async () =>
                addFound(await findAlbum(album.title, () => matchAlbum(album))),
            ),
        [addFound],
    );
    const addAlbumOfSong = useCallback(
        (track: DiscoverResult) =>
            runOnce(`song:${track.artist}:${track.name}`, async () =>
                addFound(
                    await findAlbum(track.album ?? track.name, () =>
                        matchSongAlbum(track),
                    ),
                ),
            ),
        [addFound],
    );

    const addSong = useCallback(
        (song: SongDownload) =>
            runOnce(`${song.kind}:${song.title}`, () => acquire(song)),
        [acquire],
    );

    return useMemo(
        () => ({ policy, kind, addSong, openAlbum, addAlbum, addAlbumOfSong }),
        [policy, kind, addSong, openAlbum, addAlbum, addAlbumOfSong],
    );
}
