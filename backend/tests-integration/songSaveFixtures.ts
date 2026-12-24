/** A real library folder with real files, rows and queue doubles for song saving. */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { config } from "../src/config";
import type { AudioFixture } from "../src/services/__tests__/support/audioFixtures";
import { MusicScannerService } from "../src/services/musicScanner";
import { prisma } from "../src/utils/db";
import { invalidateSystemSettingsCache } from "../src/utils/systemSettings";

/** The administrator who turned saving on. */
export const ADMIN_ID = "admin-chosen";
/** Two listeners whose plays are saved. */
export const LISTENERS = ["listener-1", "listener-2"] as const;
/** The song that most tests play. */
export const SONG: AudioFixture = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    seconds: 205,
};
/** Identity of the YouTube copy of `SONG`. */
export const YOUTUBE_IDENTITY = "ytmusic:dQw4w9WgXcQ";
/** Library path of the YouTube copy of `SONG`. */
export const YOUTUBE_PATH = "The National/Boxer/01. Fake Empire.mp3";
/** Library path of the TIDAL download of `SONG`. */
export const TIDAL_PATH = "The National/Boxer/01. Fake Empire.flac";

/** Create an empty music folder and point the application at it. */
export async function createLibrary(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "song-save-"));
    config.music.musicPath = root;
    config.music.transcodeCachePath = join(root, ".cache");
    return root;
}

/** Write one file below the music folder. */
export async function writeLibraryFile(
    relativePath: string,
    bytes: Buffer,
): Promise<string> {
    const file = join(config.music.musicPath, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    return file;
}

/** List every file below the music folder, sorted. */
export async function listLibraryFiles(): Promise<string[]> {
    const entries = await readdir(config.music.musicPath, {
        recursive: true,
        withFileTypes: true,
    });
    return entries
        .filter((entry) => !entry.isDirectory())
        .map((entry) =>
            join(entry.parentPath, entry.name).slice(
                config.music.musicPath.length + 1,
            ),
        )
        .sort();
}

/** Run a full library scan on the real files. */
export function scanEverything() {
    return new MusicScannerService().scanLibrary(config.music.musicPath);
}

/** Turn saving on, with the admin TIDAL connection at lossless quality. */
export async function configureSaving(
    settings: Record<string, unknown> = {},
): Promise<void> {
    const data = {
        saveTidalPlays: true,
        saveYoutubePlays: true,
        upgradeYoutubeSongs: true,
        savePlaysAdminId: ADMIN_ID,
        tidalEnabled: true,
        tidalAccessToken: "token",
        tidalRefreshToken: "token",
        tidalQuality: "LOSSLESS",
        ytMusicEnabled: true,
        discNoBackfillDone: true,
        ...settings,
    };
    await prisma.systemSettings.upsert({
        where: { id: "default" },
        create: { id: "default", ...data },
        update: data,
    });
    invalidateSystemSettingsCache();
}

/** Create the users that the tests refer to. */
export async function seedUsers(): Promise<void> {
    const users = [
        { id: "admin-oldest", role: "admin", createdAt: new Date(1_000) },
        { id: ADMIN_ID, role: "admin", createdAt: new Date(2_000) },
        ...LISTENERS.map((id) => ({ id, role: "user" })),
    ];
    await prisma.user.createMany({
        data: users.map((user) => ({ ...user, username: user.id })),
    });
}

let nextPlay = 0;

/** Record a finished TIDAL play of a song and return the play id. */
export async function playTidalSong(
    userId: string,
    song: Partial<AudioFixture> & { tidalId?: number; isrc?: string } = {},
): Promise<string> {
    const { tidalId = 42, isrc, ...tags } = song;
    const { title, artist, album, seconds } = { ...SONG, ...tags };
    const names = { title, artist, album, duration: seconds, isrc };
    const track = await prisma.trackTidal.upsert({
        where: { tidalId },
        create: { tidalId, ...names },
        update: names,
    });
    const id = `play-${(nextPlay += 1)}`;
    await prisma.play.create({
        data: {
            id,
            userId,
            source: "TIDAL",
            trackTidalId: track.id,
            clientPlayId: id,
            completedAt: new Date(),
        },
    });
    return id;
}

/** Record a finished YouTube Music play and return the play id. */
export async function playYoutubeSong(
    userId: string,
    tags: Partial<AudioFixture> = {},
): Promise<string> {
    const { title, artist, album, seconds } = { ...SONG, ...tags };
    const names = { title, artist, album, duration: seconds };
    const track = await prisma.trackYtMusic.upsert({
        where: { videoId: "dQw4w9WgXcQ" },
        create: { videoId: "dQw4w9WgXcQ", ...names },
        update: names,
    });
    const id = `play-${(nextPlay += 1)}`;
    await prisma.play.create({
        data: {
            id,
            userId,
            source: "YOUTUBE_MUSIC",
            trackYtMusicId: track.id,
            clientPlayId: id,
            completedAt: new Date(),
        },
    });
    return id;
}

/** Remove everything a test created, except the users. */
export async function clearLibrary(root: string): Promise<void> {
    await prisma.musicRequest.deleteMany({});
    await prisma.downloadJob.deleteMany({});
    await prisma.play.deleteMany({});
    await prisma.trackMapping.deleteMany({});
    await prisma.trackTidal.deleteMany({});
    await prisma.trackYtMusic.deleteMany({});
    await prisma.track.deleteMany({});
    await prisma.ownedAlbum.deleteMany({});
    await prisma.album.deleteMany({});
    await prisma.artist.deleteMany({});
    await rm(root, { recursive: true, force: true });
}
