import fs from "node:fs";
import { resolveAppVersion } from "../appVersion";

describe("app version", () => {
    afterEach(() => jest.restoreAllMocks());

    it("reads the backend package version", () => {
        expect(resolveAppVersion()).toMatch(/^\d+\.\d+\.\d+/);
    });

    it.each(["{}", '{"version":0}', '{"version":""}'])(
        "rejects a bad manifest and reads the valid version on retry: %s",
        (manifest) => {
            const version = resolveAppVersion();
            // Jest reads source maps through the same API while formatting thrown errors.
            jest.spyOn(fs, "readFileSync").mockReturnValueOnce(manifest);
            expect(() => resolveAppVersion()).toThrow(
                "missing a string version",
            );
            expect(resolveAppVersion()).toBe(version);
        },
    );
});
