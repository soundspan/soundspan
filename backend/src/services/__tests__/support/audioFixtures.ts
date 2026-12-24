/** Build small valid audio files, so tests can use the real tag parser. */
import { createHash } from "node:crypto";

/** Tags and length of a generated file. */
export interface AudioFixture {
    title: string;
    artist: string;
    album: string;
    /** Defaults to the artist. */
    albumArtist?: string;
    /** Provider identity, such as `ytmusic:<id>`. */
    comment?: string;
    seconds: number;
    /** Changes the audio bytes without changing the tags. */
    seed?: number;
}

/**
 * Name the content of a file. Jest needs seconds to compare two songs byte by
 * byte, and nothing to compare two digests.
 */
export function digestOf(bytes: Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

const SAMPLE_RATE = 44_100;
const MP3_SAMPLES_PER_FRAME = 1_152;
const MP3_FRAME_BYTES = 417;

function synchsafe(size: number): Buffer {
    return Buffer.from([21, 14, 7, 0].map((shift) => (size >> shift) & 0x7f));
}

function id3Frame(id: string, ...texts: string[]): Buffer {
    const body = Buffer.concat([
        Buffer.from([3]),
        Buffer.from(texts.join("\0"), "utf8"),
    ]);
    return Buffer.concat([
        Buffer.from(id, "latin1"),
        synchsafe(body.length),
        Buffer.alloc(2),
        body,
    ]);
}

/** A lossy MP3 with the TXXX comment that ffmpeg writes. */
export function mp3File(fixture: AudioFixture): Buffer {
    const frames = Buffer.concat([
        id3Frame("TIT2", fixture.title),
        ...(fixture.artist ? [id3Frame("TPE1", fixture.artist)] : []),
        id3Frame("TPE2", fixture.albumArtist ?? fixture.artist),
        id3Frame("TALB", fixture.album),
        ...(fixture.comment
            ? [id3Frame("TXXX", "comment", fixture.comment)]
            : []),
    ]);
    const frame = Buffer.alloc(MP3_FRAME_BYTES, fixture.seed ?? 0);
    Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(frame);
    const count = Math.ceil(
        (fixture.seconds * SAMPLE_RATE) / MP3_SAMPLES_PER_FRAME,
    );
    return Buffer.concat([
        Buffer.from("ID3\x04\0\0", "latin1"),
        synchsafe(frames.length),
        frames,
        ...Array.from({ length: count }, () => frame),
    ]);
}

function flacBlock(type: number, body: Buffer, last: boolean): Buffer {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    header[0] = type | (last ? 0x80 : 0);
    return Buffer.concat([header, body]);
}

function littleEndian(value: number): Buffer {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
}

function vorbisComments(comments: string[]): Buffer {
    const entries = ["soundspan", ...comments].map((entry) =>
        Buffer.from(entry, "utf8"),
    );
    const [vendor, ...fields] = entries.map((entry) =>
        Buffer.concat([littleEndian(entry.length), entry]),
    );
    return Buffer.concat([vendor, littleEndian(fields.length), ...fields]);
}

function streamInfo(seconds: number): Buffer {
    const body = Buffer.alloc(34);
    body.writeUInt16BE(4_096, 0);
    body.writeUInt16BE(4_096, 2);
    // 20 bits sample rate, 3 bits channels, 5 bits sample size, 36 bits samples.
    const packed =
        (BigInt(SAMPLE_RATE) << 44n) |
        (1n << 41n) |
        (15n << 36n) |
        BigInt(seconds * SAMPLE_RATE);
    body.writeBigUInt64BE(packed, 10);
    return body;
}

/** A FLAC with real headers and tags, and filler instead of audio frames. */
export function flacFile(fixture: AudioFixture): Buffer {
    const comments = [
        `TITLE=${fixture.title}`,
        ...(fixture.artist ? [`ARTIST=${fixture.artist}`] : []),
        `ALBUMARTIST=${fixture.albumArtist ?? fixture.artist}`,
        `ALBUM=${fixture.album}`,
        ...(fixture.comment ? [`COMMENT=${fixture.comment}`] : []),
    ];
    return Buffer.concat([
        Buffer.from("fLaC", "latin1"),
        flacBlock(0, streamInfo(fixture.seconds), false),
        flacBlock(4, vorbisComments(comments), true),
        Buffer.alloc(8_192, fixture.seed ?? 1),
    ]);
}
