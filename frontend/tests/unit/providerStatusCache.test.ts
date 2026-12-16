import assert from "node:assert/strict";
import test from "node:test";
import {
    providerStatusTtl,
    PROVIDER_STATUS_NEGATIVE_TTL_MS,
    PROVIDER_STATUS_POSITIVE_TTL_MS,
    createProviderStatusCacheEntry,
    isProviderStatusCacheFresh,
} from "../../lib/providerStatus";

test("provider status cache keeps successful availability longer than failures", () => {
    const now = 1_000_000;
    const positive = createProviderStatusCacheEntry(true, now);
    const negative = createProviderStatusCacheEntry(false, now);

    assert.equal(
        isProviderStatusCacheFresh(
            positive,
            now + PROVIDER_STATUS_POSITIVE_TTL_MS - 1,
        ),
        true,
    );
    assert.equal(
        isProviderStatusCacheFresh(
            positive,
            now + PROVIDER_STATUS_POSITIVE_TTL_MS,
        ),
        false,
    );

    assert.equal(
        isProviderStatusCacheFresh(
            negative,
            now + PROVIDER_STATUS_NEGATIVE_TTL_MS - 1,
        ),
        true,
    );
    assert.equal(
        isProviderStatusCacheFresh(
            negative,
            now + PROVIDER_STATUS_NEGATIVE_TTL_MS,
        ),
        false,
    );
});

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
