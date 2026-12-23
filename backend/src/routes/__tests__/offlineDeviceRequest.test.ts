import {
    MAX_RECONCILE_TRACKS,
    parsePartIndex,
    parsePartQuery,
    parsePrepareRequest,
    parseReconcileRequest,
} from "../offlineDeviceRequest";

const version = `${"a".repeat(32)}-${"0".repeat(32)}`;
const saved = { trackId: "track-1", version, quality: "high" };

describe("offline device requests", () => {
    it("accepts a known quality and rejects everything else", () => {
        expect(parsePrepareRequest({ quality: "original" })).toBe("original");
        for (const body of [{}, null, "high", { quality: "lossless" }]) {
            expect(parsePrepareRequest(body)).toBeNull();
        }
    });

    it("requires a quality and a well-formed version for a part", () => {
        expect(parsePartQuery({ quality: "low", version })).toEqual({
            quality: "low",
            version,
        });
        for (const query of [
            { version },
            { quality: "low" },
            { quality: "low", version: "latest" },
            { quality: "low", version: [version, version] },
        ]) {
            expect(parsePartQuery(query)).toBeNull();
        }
    });

    it.each([
        ["0", 0],
        ["12", 12],
        ["-1", null],
        ["1.5", null],
        ["1e3", null],
        ["", null],
        ["99999999", null],
    ])("reads part index %p as %p", (value, expected) => {
        expect(parsePartIndex(value)).toBe(expected);
    });

    it("bounds the number and shape of saved tracks", () => {
        const full = Array.from({ length: MAX_RECONCILE_TRACKS }, () => saved);
        expect(parseReconcileRequest({ tracks: full })).toHaveLength(
            MAX_RECONCILE_TRACKS,
        );
        expect(parseReconcileRequest({ tracks: [...full, saved] })).toBeNull();
        expect(
            parseReconcileRequest({ tracks: [{ ...saved, trackId: "" }] }),
        ).toBeNull();
        expect(parseReconcileRequest({})).toBeNull();
    });
});
