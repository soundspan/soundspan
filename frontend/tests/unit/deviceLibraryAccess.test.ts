import assert from "node:assert/strict";
import test from "node:test";
import { createDeviceAccess } from "../../lib/deviceLibrary/access";
import {
    isAbandoned,
    OFFLINE_ACCESS_MS,
    remainingOfflineAccess,
    toScopeKey,
} from "../../lib/deviceLibrary/scope";
import { DeviceStorageFullError } from "../../lib/deviceLibrary/storage";
import { findUnsupportedReason } from "../../lib/deviceLibrary/support";
import { makeFile, MemoryDeviceStorage } from "../fixtures/deviceLibrary";

const DAY = 24 * 60 * 60 * 1000;
const scopeOf = (userId: string) => ({
    origin: "https://music.test",
    apiBase: "",
    userId,
});
const alice = { id: "alice", username: "alice", role: "user" };

function setUp() {
    const storage = new MemoryDeviceStorage();
    const session = { marker: null as string | null, now: 100 * DAY };
    const access = createDeviceAccess({
        storage,
        marker: {
            read: () => session.marker,
            write: (scope) => (session.marker = scope),
            clear: () => (session.marker = null),
        },
        now: () => session.now,
    });
    const saveMusic = (scope: string) =>
        storage.seed({ files: [makeFile({ scope })] });
    return { storage, session, access, saveMusic };
}

test("a confirmed account with saved music may play offline for 30 days", async () => {
    const { access, session, saveMusic } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    assert.equal(await access.findOfflineAccount(), null);
    saveMusic(scope);
    session.now += 30 * DAY - 1;
    const account = await access.findOfflineAccount();
    assert.equal(account?.user.id, "alice");
    assert.equal(account?.remainingMs, 1);
    session.now += 1;
    assert.equal(await access.findOfflineAccount(), null);
    await access.confirm(scopeOf("alice"), alice);
    assert.notEqual(await access.findOfflineAccount(), null);
});

test("music of another account or server never unlocks", async () => {
    const { access, session, saveMusic } = setUp();
    saveMusic(await access.confirm(scopeOf("alice"), alice));
    await access.confirm(scopeOf("bob"), { ...alice, id: "bob" });
    assert.equal(await access.findOfflineAccount(), null);
    session.marker = null;
    assert.equal(await access.findOfflineAccount(), null);
    const other = { ...scopeOf("alice"), origin: "https://other.test" };
    assert.notEqual(toScopeKey(other), toScopeKey(scopeOf("alice")));
});

test("a rejected session locks and keeps the files", async () => {
    const { access, session, storage, saveMusic } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    saveMusic(scope);
    await access.reject();
    session.marker = scope;
    assert.equal(await access.findOfflineAccount(), null);
    assert.equal(storage.files.size, 1);
    await access.confirm(scopeOf("alice"), alice);
    assert.notEqual(await access.findOfflineAccount(), null);
});

test("sign-out deletes the music or keeps it locked", async () => {
    for (const keepFiles of [false, true]) {
        const { access, session, storage, saveMusic } = setUp();
        saveMusic(await access.confirm(scopeOf("alice"), alice));
        await access.signOut(keepFiles);
        assert.equal(storage.files.size, keepFiles ? 1 : 0);
        assert.equal(session.marker, null);
        assert.equal(await access.findOfflineAccount(), null);
    }
});

test("a full device keeps saved music available", async () => {
    const { access, storage, saveMusic } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    saveMusic(scope);
    storage.writeProfile = async () => {
        throw new DeviceStorageFullError(null);
    };
    assert.equal(await access.confirm(scopeOf("alice"), alice), scope);
    await assert.rejects(
        access.confirm(scopeOf("bob"), { ...alice, id: "bob" }),
        DeviceStorageFullError,
    );
});

test("a clock set back does not extend offline access", () => {
    const profile = { checkedAt: 100 * DAY, rejectedAt: null };
    assert.equal(
        remainingOfflineAccess(profile, 100 * DAY - 60_000),
        OFFLINE_ACCESS_MS,
    );
    assert.equal(remainingOfflineAccess(profile, 99 * DAY), 0);
});

test("files of a rejected account may go 30 days after the rejection", () => {
    assert.equal(isAbandoned({ rejectedAt: null }, 1_000 * DAY), false);
    assert.equal(isAbandoned({ rejectedAt: DAY }, 31 * DAY), false);
    assert.equal(isAbandoned({ rejectedAt: DAY }, 31 * DAY + 1), true);
});

test("the first missing browser feature is named", () => {
    const full = {
        isSecureContext: true,
        hasIndexedDb: true,
        hasServiceWorker: true,
        hasDigest: true,
    };
    assert.equal(findUnsupportedReason(full), null);
    const http = {
        ...full,
        isSecureContext: false,
        hasServiceWorker: false,
        hasDigest: false,
    };
    assert.equal(findUnsupportedReason(http), "insecure");
    assert.equal(
        findUnsupportedReason({ ...full, hasIndexedDb: false }),
        "noStorage",
    );
});
