import crypto from "node:crypto";
import { BrowseCacheBusy } from "../browseResultCache";
import {
    encryptedGrantRevision,
    legacyGrantRevision,
} from "../providerCredentialRevision";

jest.mock("../../utils/logger", () => ({
    logger: { child: () => ({ debug: jest.fn() }) },
}));

const salt = "a".repeat(32);
const nonce = "b".repeat(24);
const envelope = ["v2", salt, nonce, "c".repeat(32), "deadbeef"].join(":");

afterEach(() => {
    jest.restoreAllMocks();
});

it("keeps the TIDAL v2 binding compatible with existing sidecar sessions", () => {
    const expected = crypto
        .createHash("sha256")
        .update(JSON.stringify(["tidal:envelope:v2", "listener", salt, nonce]))
        .digest("hex");
    expect(encryptedGrantRevision("tidal", "listener", envelope)).toBe(
        expected,
    );
    expect(encryptedGrantRevision("ytmusic", "listener", envelope)).not.toBe(
        expected,
    );
});

it("partitions identical YouTube envelopes by listener, salt and nonce", () => {
    const scope = encryptedGrantRevision("ytmusic", "listener", envelope);
    expect(scope).toMatch(/^[a-f0-9]{64}$/);
    expect(encryptedGrantRevision("ytmusic", "other", envelope)).not.toBe(
        scope,
    );
    for (const part of [salt, nonce]) {
        const replacement = envelope.replace(part, "d".repeat(part.length));
        expect(
            encryptedGrantRevision("ytmusic", "listener", replacement),
        ).not.toBe(scope);
    }
});

it.each([
    "",
    "legacy",
    envelope.replace(salt, "bad"),
    envelope.replace(nonce, "bad"),
])("denies malformed v2 metadata %#", (value) => {
    expect(encryptedGrantRevision("ytmusic", "listener", value)).toBeNull();
});

it("keeps the previous legacy TIDAL binding and separates providers", async () => {
    const expected = crypto
        .scryptSync("fixture", "soundspan:tidal:legacy:listener", 32, {
            N: 2 ** 14,
            r: 8,
            p: 5,
        })
        .toString("hex");
    const tidal = await legacyGrantRevision("tidal", "listener", "fixture");
    const other = await legacyGrantRevision("ytmusic", "listener", "fixture");
    expect(tidal).toBe(expected);
    expect(other).toMatch(/^[a-f0-9]{64}$/);
    expect(other).not.toBe(tidal);
});

it("shares capacity across both providers and releases it on derivation failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const work = jest
        .spyOn(crypto, "scrypt")
        .mockImplementation((_input, _salt, _length, _options, done) => {
            void gate.then(() =>
                done(new Error("unavailable"), Buffer.alloc(0)),
            );
        });
    const read = (i: number) =>
        legacyGrantRevision(
            i % 2 ? "tidal" : "ytmusic",
            "listener-" + i,
            "fixture",
        );
    const jobs = Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => read(i)),
    );
    try {
        await expect(read(8)).rejects.toBeInstanceOf(BrowseCacheBusy);
        expect(work).toHaveBeenCalledTimes(2);
    } finally {
        release();
        await jobs;
    }
    expect((await jobs).every((row) => row.status === "rejected")).toBe(true);
    expect(work).toHaveBeenCalledTimes(8);
    work.mockImplementationOnce((_input, _salt, _length, _options, done) =>
        done(null, Buffer.alloc(32)),
    );
    await expect(read(9)).resolves.toHaveLength(64);
});
