const mockConfig = { music: { musicPath: "" } };
jest.mock("../../../config", () => ({ config: mockConfig }));

import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
    type AudioFixture,
    flacFile,
    mp3File,
} from "../../__tests__/support/audioFixtures";
import type { ProviderSong } from "../../songSave/libraryPresence";
import type { LibrarySong } from "../../songSave/songMatching";
import { allowsUpgrades, findUpgradeTarget } from "../upgradeEligibility";
import { findTargetCopy, findYoutubeCopy } from "../youtubeCopy";

const IDENTITY = "ytmusic:dQw4w9WgXcQ";
const PATH = "The National/Boxer/01. Fake Empire.mp3";
const tags: AudioFixture = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    comment: IDENTITY,
    seconds: 205,
};
const song: ProviderSong = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    duration: 205,
    isrc: null,
    row: null,
};
const track: LibrarySong = {
    id: "track-1",
    title: "Fake Empire",
    artistName: "The National",
    albumTitle: "Boxer",
    duration: 205,
    filePath: PATH,
};
const target = {
    replacesTrackId: "track-1",
    replacesPath: PATH,
    replacesIdentity: IDENTITY,
    recordingTitle: "Fake Empire",
    recordingArtist: "The National",
    recordingAlbum: "Boxer",
    recordingDuration: 205,
};

let root: string;
async function write(relativePath: string, bytes: Buffer): Promise<string> {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    return file;
}

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "upgrade-eligibility-"));
    mockConfig.music.musicPath = root;
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("whether TIDAL can improve YouTube copies", () => {
    it.each([
        [true, "LOSSLESS", true],
        [true, "HI_RES_LOSSLESS", true],
        [true, "HIGH", false],
        [true, null, false],
        [false, "LOSSLESS", false],
        [null, "LOSSLESS", false],
    ])(
        "with the setting %p and quality %p is %p",
        (upgradeYoutubeSongs, tidalQuality, allowed) => {
            expect(allowsUpgrades({ upgradeYoutubeSongs, tidalQuality })).toBe(
                allowed,
            );
        },
    );
});

describe("the file that a song may replace", () => {
    const find = (
        played: Partial<ProviderSong> = {},
        filed: Partial<LibrarySong> = {},
    ) =>
        findUpgradeTarget(
            { ...song, ...played },
            { kind: "one", track: { ...track, ...filed } },
        );

    it("is the only copy, downloaded from YouTube, of the same recording", async () => {
        await write(PATH, mp3File(tags));
        await expect(find()).resolves.toEqual(target);
    });

    it.each(["absent", "present"] as const)(
        "is nothing when the library holds the song as %s",
        async (kind) => {
            await write(PATH, mp3File(tags));
            await expect(findUpgradeTarget(song, { kind })).resolves.toBeNull();
        },
    );

    it.each<[string, Partial<ProviderSong>, Partial<LibrarySong>]>([
        ["a track of another album", {}, { albumTitle: "Best Of" }],
        ["a track of another length", {}, { duration: 215 }],
        ["a live track", {}, { title: "Fake Empire (Live)" }],
        ["a song without an album", { album: null }, {}],
        ["a song without a length", { duration: null }, {}],
    ])("is nothing for %s", async (_case, played, filed) => {
        await write(PATH, mp3File(tags));
        await expect(find(played, filed)).resolves.toBeNull();
    });

    // The database can still describe the file that was there before.
    it.each<[string, Buffer]>([
        ["has no identity", mp3File({ ...tags, comment: "" })],
        ["is lossless", flacFile(tags)],
        ["has another title", mp3File({ ...tags, title: "Slow Show" })],
        ["has another length", mp3File({ ...tags, seconds: 90 })],
        ["has another artist", mp3File({ ...tags, artist: "Somebody Else" })],
        [
            "is a soundtrack song that somebody else performs",
            mp3File({
                ...tags,
                albumArtist: "The National",
                artist: "Somebody Else",
            }),
        ],
        ["has another album", mp3File({ ...tags, album: "Another Album" })],
        ["cannot be read", Buffer.from("broken")],
    ])("is nothing when the file itself %s", async (_case, bytes) => {
        await write(PATH, bytes);
        await expect(find()).resolves.toBeNull();
    });

    it("is nothing when the file is gone or a link", async () => {
        await expect(find()).resolves.toBeNull();
        const file = await write("elsewhere.mp3", mp3File(tags));
        await mkdir(dirname(join(root, PATH)), { recursive: true });
        await symlink(file, join(root, PATH));
        await expect(find()).resolves.toBeNull();
    });
});

describe("the copy that an upgrade was decided for", () => {
    const hidden = `.soundspan-replaced/${PATH}`;

    it("is found in the hidden folder, where no new upgrade looks", async () => {
        await write(hidden, mp3File(tags));
        await expect(
            findTargetCopy(root, hidden, target),
        ).resolves.toMatchObject({
            identity: IDENTITY,
            file: { relativePath: hidden },
        });
        await expect(findYoutubeCopy(root, hidden, target)).resolves.toBeNull();
    });

    it("is not another YouTube download of the same recording", async () => {
        await write(PATH, mp3File({ ...tags, comment: "ytmusic:otherVideo1" }));
        await expect(findTargetCopy(root, PATH, target)).resolves.toBeNull();
        await expect(
            findYoutubeCopy(root, PATH, target),
        ).resolves.toMatchObject({ identity: "ytmusic:otherVideo1" });
    });
});
