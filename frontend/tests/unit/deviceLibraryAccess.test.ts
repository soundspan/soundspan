import assert from "node:assert/strict";
import test from "node:test";
import { DeviceAccess } from "../../lib/deviceLibrary/access";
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
    const session = {
        marker: null as string | null,
        now: 100 * DAY,
        hasToken: true,
        apiBase: "",
    };
    let created = 0;
    const access = new DeviceAccess({
        storage,
        marker: {
            read: () => session.marker,
            write: (scope) => (session.marker = scope),
            clear: () => (session.marker = null),
        },
        now: () => session.now,
        createId: () => `profile-${(created += 1)}`,
        hasSession: () => session.hasToken,
        readServer: () => ({
            origin: "https://music.test",
            apiBase: session.apiBase,
        }),
    });
    const opened: string[] = [];
    /** Unlocks like a fresh start of the app does. */
    const unlock = (
        open: (scope: string) => Promise<void> = async (scope) =>
            void opened.push(scope),
    ) => {
        access.capture();
        return access.unlock(open);
    };
    const saveMusic = (scope: string) =>
        storage.seed({ files: [makeFile({ scope })] });
    return { storage, session, access, saveMusic, unlock, opened };
}

test("a confirmed account with saved music may play offline for 30 days", async () => {
    const { access, unlock, session, saveMusic } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    assert.equal(await unlock(), null);
    saveMusic(scope);
    session.now += 30 * DAY - 1;
    const account = await unlock();
    assert.equal(account?.user.id, "alice");
    assert.equal(access.remainingMs(), 1);
    session.now += 1;
    assert.equal(await unlock(), null);
    await access.confirm(scopeOf("alice"), alice);
    assert.notEqual(await unlock(), null);
});

test("music of another account or server never unlocks", async () => {
    const { access, unlock, session, saveMusic } = setUp();
    saveMusic(await access.confirm(scopeOf("alice"), alice));
    await access.confirm(scopeOf("bob"), { ...alice, id: "bob" });
    assert.equal(await unlock(), null);
    session.marker = null;
    assert.equal(await unlock(), null);
    const other = { ...scopeOf("alice"), origin: "https://other.test" };
    assert.notEqual(toScopeKey(other), toScopeKey(scopeOf("alice")));
});

test("a rejected session locks and keeps the files", async () => {
    const { access, unlock, session, storage, saveMusic } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    saveMusic(scope);
    await access.reject();
    session.marker = scope;
    assert.equal(await unlock(), null);
    assert.equal(storage.files.size, 1);
    await access.confirm(scopeOf("alice"), alice);
    assert.notEqual(await unlock(), null);
});

test("sign-out deletes the music or keeps it locked", async () => {
    for (const removeFiles of [true, false]) {
        const { access, unlock, session, storage, saveMusic } = setUp();
        saveMusic(await access.confirm(scopeOf("alice"), alice));
        await access.signOut(removeFiles);
        assert.equal(storage.files.size, removeFiles ? 0 : 1);
        assert.equal(session.marker, null);
        assert.equal(await unlock(), null);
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

test("only a session of this server unlocks the captured account", async () => {
    const { access, session, saveMusic, unlock, opened } = setUp();
    saveMusic(await access.confirm(scopeOf("alice"), alice));
    session.apiBase = "https://other-api.test";
    assert.equal(await unlock(), null);
    session.apiBase = "";
    session.hasToken = false;
    assert.equal(await unlock(), null);
    assert.deepEqual(opened, []);
    session.hasToken = true;
    assert.notEqual(await unlock(), null);
});

for (const [name, end] of [
    ["rejection", (access: DeviceAccess) => access.reject()],
    ["sign-out", (access: DeviceAccess) => access.signOut(false)],
    ["server answer", async (access: DeviceAccess) => access.accept()],
    [
        "sign-in of another account",
        (access: DeviceAccess) =>
            access.confirm(scopeOf("bob"), { ...alice, id: "bob" }),
    ],
] as const) {
    test(`a ${name} ends an unlock that is still opening`, async () => {
        const { access, session, saveMusic, unlock } = setUp();
        const scope = await access.confirm(scopeOf("alice"), alice);
        saveMusic(scope);
        const opening = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        const pending = unlock(() => {
            started.resolve();
            return opening.promise;
        });
        await started.promise;
        await end(access);
        // Even a marker that comes back cannot revive this unlock.
        session.marker = scope;
        opening.resolve();
        assert.equal(await pending, null);
    });
}

test("an unlocked account loses its access with the session", async () => {
    const { access, saveMusic, unlock } = setUp();
    saveMusic(await access.confirm(scopeOf("alice"), alice));
    const account = await unlock();
    assert.equal(account?.isCurrent(), true);
    await access.reject();
    assert.equal(account?.isCurrent(), false);
});

test("a rejection after the tokens are gone still marks the account", async () => {
    const { access, session, storage } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    access.capture();
    session.marker = null;
    session.hasToken = false;
    await access.reject();
    assert.equal(storage.profiles.get(scope)?.rejectedAt, session.now);
});

test("account data keeps its identity until it is deleted", async () => {
    const { access, storage } = setUp();
    const scope = await access.confirm(scopeOf("alice"), alice);
    const first = storage.profiles.get(scope)?.profileId;
    await access.confirm(scopeOf("alice"), alice);
    assert.equal(storage.profiles.get(scope)?.profileId, first);
    await access.signOut(true);
    await access.confirm(scopeOf("alice"), alice);
    assert.notEqual(storage.profiles.get(scope)?.profileId, first);
});

test("a confirmation that is still running cannot restore a deleted account", async () => {
    const { access, storage } = setUp();
    const read = Promise.withResolvers<null>();
    storage.readProfile = () => read.promise;
    const confirmed = access.confirm(scopeOf("alice"), alice);
    await access.signOut(true);
    read.resolve(null);
    await confirmed;
    assert.equal(storage.profiles.size, 0);
});

test("only a confirmation renews the deadline of the open account", async () => {
    const { access, session, saveMusic, unlock } = setUp();
    let changes = 0;
    access.subscribe(() => (changes += 1));
    assert.equal(access.remainingMs(), null);
    saveMusic(await access.confirm(scopeOf("alice"), alice));
    assert.equal(changes, 1);
    session.now += 29 * DAY;
    assert.equal(access.remainingMs(), DAY);
    await access.confirm(scopeOf("alice"), alice);
    assert.equal(access.remainingMs(), 30 * DAY);
    // Opening it again without a server keeps the time of the last check.
    session.now += 10 * DAY;
    await unlock();
    assert.equal(access.remainingMs(), 20 * DAY);
    session.now -= 11 * DAY;
    assert.equal(access.remainingMs(), 0);
    access.expire();
    assert.equal(access.remainingMs(), null);
});

test("contents count as empty only after a successful read", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { access, storage, saveMusic } = setUp();
    assert.equal(await access.readContents(), "empty");
    const scope = await access.confirm(scopeOf("alice"), alice);
    assert.equal(await access.readContents(), "empty");
    const { listFiles } = storage;
    storage.listFiles = async () => {
        throw new Error("Storage failed");
    };
    assert.equal(await access.readContents(), "unknown");
    storage.listFiles = () => new Promise(() => {});
    const pending = access.readContents();
    t.mock.timers.tick(3_000);
    assert.equal(await pending, "unknown");
    storage.listFiles = listFiles;
    saveMusic(scope);
    assert.equal(await access.readContents(), "music");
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
