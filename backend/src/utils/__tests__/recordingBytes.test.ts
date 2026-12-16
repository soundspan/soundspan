import {
    deriveBitrateKbps,
    exactBytes,
    numericBytes,
    withNumericFileSize,
} from "../recordingBytes";

describe("recording byte counts", () => {
    it("retains fractional kbps until the caller rounds for display", () => {
        expect(deriveBitrateKbps(4_294_967_297n, 3600)).toBeCloseTo(
            9544.371771,
            6,
        );
        expect(deriveBitrateKbps(0n, 3600)).toBe(0);
    });

    it.each([0, null])(
        "omits bitrate without a positive duration (%s)",
        (duration) => {
            expect(deriveBitrateKbps(8_000_000n, duration)).toBeNull();
        },
    );

    it.each([
        0,
        2_147_483_647,
        2_147_483_648,
        4_294_967_297,
        Number.MAX_SAFE_INTEGER,
    ])("preserves %s across storage and JSON", (size) => {
        expect(exactBytes(size)).toBe(BigInt(size));
        expect(numericBytes(BigInt(size))).toBe(size);
        const original = { id: "id", fileSize: BigInt(size), title: "Concert" };
        const projected = withNumericFileSize(original);
        expect(JSON.parse(JSON.stringify(projected))).toEqual({
            ...original,
            fileSize: size,
        });
        expect(original.fileSize).toBe(BigInt(size));
    });

    it.each([-1, -1n, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        "rejects an invalid input %s",
        (value) => {
            expect(() => exactBytes(value)).toThrow(RangeError);
            expect(() => numericBytes(value)).toThrow(RangeError);
        },
    );

    it("does not round a stored total to fit a wire number", () => {
        const total = 9_007_199_254_740_993n;
        expect(exactBytes(total)).toBe(total);
        expect(() => numericBytes(total)).toThrow(RangeError);
    });
});
