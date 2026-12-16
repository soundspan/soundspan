import assert from "node:assert/strict";
import test from "node:test";
import { providerStatusTtl } from "../../lib/providerStatus";
test("provider status favors healthy connections and retries unavailable or unknown ones", () => {
    const publicStatus = {
        enabled: true,
        available: true,
        authenticated: false,
    };
    assert.equal(providerStatusTtl("tidal", publicStatus), 5000);
    assert.equal(providerStatusTtl("youtube", publicStatus), 60000);
    for (const provider of ["tidal", "youtube"] as const) {
        assert.equal(
            providerStatusTtl(provider, {
                ...publicStatus,
                authenticated: true,
            }),
            60000,
        );
        assert.equal(
            providerStatusTtl(provider, { ...publicStatus, available: false }),
            5000,
        );
        assert.equal(providerStatusTtl(provider, null), 5000);
    }
});
