import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    type AudioFixture,
    flacFile,
    mp3File,
} from "../../__tests__/support/audioFixtures";
import {
    holdsRecording,
    readSongAudio,
    readSongIdentities,
    youtubeIdentity,
} from "../songAudio";

const tags: AudioFixture = {
    title: "Song",
    artist: "Artist",
    album: "Album",
    comment: "ytmusic:dQw4w9WgXcQ",
    seconds: 200,
};

describe("song audio facts", () => {
    let folder: string;
    beforeAll(async () => {
        folder = await mkdtemp(join(tmpdir(), "song-audio-"));
    });
    afterAll(() => rm(folder, { recursive: true, force: true }));

    async function read(name: string, bytes: Buffer) {
        const absolutePath = join(folder, name);
        await writeFile(absolutePath, bytes);
        return readSongAudio({ absolutePath, relativePath: name });
    }

    it("recognizes an MP3 that the YouTube sidecar wrote", async () => {
        const audio = await read("song.mp3", mp3File(tags));
        expect(audio).toMatchObject({ title: "Song", lossless: false });
        expect(Math.round(audio.duration)).toBe(200);
        expect([...audio.identities]).toEqual([tags.comment]);
        expect(youtubeIdentity(audio)).toBe(tags.comment);
    });

    it("recognizes a lossless TIDAL file", async () => {
        const audio = await read(
            "song.flac",
            flacFile({ ...tags, comment: "tidal:42" }),
        );
        expect(audio).toMatchObject({ lossless: true, duration: 200 });
        expect(audio.identities.has("tidal:42")).toBe(true);
        expect(youtubeIdentity(audio)).toBeNull();
    });

    it.each([
        ["a lossy file without an identity", mp3File({ ...tags, comment: "" })],
        [
            "a comment that only mentions an identity",
            mp3File({ ...tags, comment: "from ytmusic:dQw4w9WgXcQ" }),
        ],
        ["a lossy TIDAL file", mp3File({ ...tags, comment: "tidal:42" })],
        ["a lossless file with a YouTube identity", flacFile(tags)],
    ])("does not treat %s as a YouTube copy", async (_case, bytes) => {
        const name = bytes.subarray(0, 4).toString() === "fLaC" ? "f" : "m";
        const extension = name === "f" ? "flac" : "mp3";
        const audio = await read(`${name}.${extension}`, bytes);
        expect(youtubeIdentity(audio)).toBeNull();
    });

    it("reads a held file that has no extension", async () => {
        const audio = await read(".soundspan-held", mp3File(tags));
        expect(youtubeIdentity(audio)).toBe(tags.comment);
    });

    it.each([
        [{}, true],
        [{ recordingTitle: "SONG", recordingDuration: 202 }, true],
        [{ recordingTitle: "Song (Live)" }, false],
        [{ recordingArtist: "Somebody" }, false],
        [{ recordingAlbum: "Other" }, false],
        [{ recordingDuration: 210 }, false],
    ])(
        "compares the file with the expected recording %j: %p",
        async (change, expected) => {
            const audio = await read("song.mp3", mp3File(tags));
            const recording = {
                recordingTitle: "Song",
                recordingArtist: "Artist",
                recordingAlbum: "Album",
                recordingDuration: 200,
            };
            expect(holdsRecording(audio, { ...recording, ...change })).toBe(
                expected,
            );
        },
    );

    it.each([
        ["the artist itself", { artist: "Artist" }, true],
        ["one of several artists", { artist: "Artist, Guest" }, true],
        ["a guest first", { artist: "Guest & Artist" }, true],
        ["another artist", { artist: "Performer" }, false],
        ["no artist", { artist: "" }, true],
    ])(
        "with album artist Artist and %s as track artist",
        async (_case, change, expected) => {
            const fixture = { ...tags, albumArtist: "Artist", ...change };
            const recording = {
                recordingTitle: "Song",
                recordingArtist: "Artist",
                recordingAlbum: "Album",
                recordingDuration: 200,
            };
            for (const audio of [
                await read("song.mp3", mp3File(fixture)),
                await read("song.flac", flacFile(fixture)),
            ])
                expect(holdsRecording(audio, recording)).toBe(expected);
        },
    );

    // Shapes that music-metadata returns for files written by ffmpeg.
    it.each([
        ["TXXX:comment", "ytmusic:dQw4w9WgXcQ"],
        ["COMM", { language: "und", text: "ytmusic:dQw4w9WgXcQ" }],
        ["©cmt", "ytmusic:dQw4w9WgXcQ"],
        ["DESCRIPTION", "ytmusic:dQw4w9WgXcQ"],
        ["COMMENT", "ytmusic:dQw4w9WgXcQ"],
    ])("reads an identity from the tag %s", (id, value) => {
        expect([...readSongIdentities({ any: [{ id, value }] })]).toEqual([
            "ytmusic:dQw4w9WgXcQ",
        ]);
    });

    it("reports two identities, so nobody treats the file as its own", () => {
        const identities = readSongIdentities({
            any: [
                { id: "COMM", value: { text: "ytmusic:dQw4w9WgXcQ" } },
                { id: "TXXX:description", value: "tidal:42" },
            ],
        });
        expect(identities.size).toBe(2);
        expect(
            youtubeIdentity({
                title: "Song",
                artists: ["Artist"],
                album: "Album",
                duration: 200,
                lossless: false,
                formatLabel: "MP3",
                identities,
            }),
        ).toBeNull();
    });
});
