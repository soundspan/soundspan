import {
    isScopeOf,
    remainingOfflineAccess,
    toScopeKey,
    type DeviceScope,
    type DeviceServerIdentity,
} from "./scope";
import { DEFAULT_BUDGET_BYTES } from "./transferPolicy";
import { DeviceStorageFullError, type DeviceStorage } from "./storage";
import type { DeviceProfile } from "./types";

/** Account fields that the app needs to run without the server. */
export type DeviceUser = DeviceProfile["user"];

/** An account that may use its saved music without the server. */
export interface OfflineAccount {
    user: DeviceUser;
    scope: string;
    /** False once a rejection, sign-out or other session replaced it. */
    isCurrent(): boolean;
}

/** What this device holds for the account that signs out. */
export type DeviceContents = "empty" | "music" | "unknown";

/** Ties the stored session to one account. The API client removes it. */
export interface AccountMarker {
    read(): string | null;
    write(scope: string): void;
    clear(): void;
}

interface AccessDependencies {
    storage: DeviceStorage;
    marker: AccountMarker;
    now(): number;
    createId(): string;
    /** True while the browser holds a session that the server may confirm. */
    hasSession(): boolean;
    /** The server that this page talks to. */
    readServer(): DeviceServerIdentity;
}

function createProfile(
    scope: string,
    { id, username, displayName, role }: DeviceUser,
    checkedAt: number,
    profileId: string,
): DeviceProfile {
    return {
        scope,
        profileId,
        user: { id, username, displayName, role },
        checkedAt,
        rejectedAt: null,
        budgetBytes: DEFAULT_BUDGET_BYTES,
        quality: "high",
    };
}

const CONTENTS_TIMEOUT_MS = 3_000;

function timeoutAfter(delayMs: number): Promise<DeviceContents> {
    return new Promise((resolve) =>
        setTimeout(() => resolve("unknown"), delayMs),
    );
}

/**
 * Decides who may use saved music without the server.
 *
 * It holds one account at a time. Each change of the session starts a new
 * generation, and an unlock of an earlier generation never succeeds. The held
 * account survives the removal of the tokens, so that a rejection still knows
 * which account to lock.
 */
export class DeviceAccess {
    private generation = 0;
    private scope: string | null = null;
    /** When the server last confirmed the account that is open now. */
    private checkedAt: number | null = null;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly deps: AccessDependencies) {}

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    /** Null while no saved music is open. Only a confirmation renews it. */
    getCheckedAt = (): number | null => this.checkedAt;

    /**
     * Milliseconds until the open account must lock, with or without a server.
     * Null while nothing is open.
     */
    remainingMs(): number | null {
        const { checkedAt } = this;
        return checkedAt === null
            ? null
            : remainingOfflineAccess(
                  { checkedAt, rejectedAt: null },
                  this.deps.now(),
              );
    }

    private setCheckedAt(checkedAt: number | null): void {
        if (this.checkedAt === checkedAt) return;
        this.checkedAt = checkedAt;
        this.listeners.forEach((listener) => listener());
    }

    /**
     * Holds the account of the stored session. Call it when the app starts,
     * because the first answer of the server can already remove the tokens.
     */
    capture(): void {
        this.scope = this.readStoredScope();
    }

    /** The marker counts only with a session, and only for this server. */
    private readStoredScope(): string | null {
        const { hasSession, marker, readServer } = this.deps;
        const scope = marker.read();
        const isUsable =
            scope !== null && hasSession() && isScopeOf(scope, readServer());
        return isUsable ? scope : null;
    }

    private replace(
        scope: string | null,
        checkedAt: number | null = null,
    ): void {
        this.generation += 1;
        this.scope = scope;
        this.setCheckedAt(checkedAt);
    }

    /** The deadline passed. A later rejection still knows the account. */
    expire(): void {
        this.replace(this.scope);
    }

    /** The server answered. A pending unlock is no longer needed. */
    accept(): void {
        this.replace(null);
    }

    /** Records that the server just confirmed this account. */
    async confirm(scope: DeviceScope, user: DeviceUser): Promise<string> {
        const key = toScopeKey(scope);
        const { storage, marker, now, createId } = this.deps;
        const checkedAt = now();
        this.replace(key, checkedAt);
        const { generation } = this;
        marker.write(key);
        const known = await storage.readProfile(key);
        // A sign-out in between may have deleted this account.
        if (generation !== this.generation) return key;
        const profileId = known?.profileId ?? createId();
        const profile = createProfile(key, user, checkedAt, profileId);
        try {
            await storage.writeProfile({
                ...profile,
                budgetBytes: known?.budgetBytes ?? profile.budgetBytes,
                quality: known?.quality ?? profile.quality,
            });
        } catch (error) {
            // A full device must not lock music that is already saved.
            const isFull = error instanceof DeviceStorageFullError;
            if (!known || !isFull) throw error;
        }
        return key;
    }

    /**
     * Opens the saved music of the held account if it may play offline. The
     * result is null when the session changed at any point on the way.
     */
    async unlock(
        open: (scope: string) => Promise<void>,
    ): Promise<OfflineAccount | null> {
        const { generation, scope } = this;
        if (!scope) return null;
        const isCurrent = () =>
            this.generation === generation && this.readStoredScope() === scope;
        const { storage, now } = this.deps;
        const profile = await storage.readProfile(scope);
        if (!profile || remainingOfflineAccess(profile, now()) === 0) {
            return null;
        }
        const files = await storage.listFiles(scope);
        if (files.length === 0 || !isCurrent()) return null;
        await open(scope);
        if (!isCurrent()) return null;
        this.setCheckedAt(profile.checkedAt);
        return { user: profile.user, scope, isCurrent };
    }

    /** Locks the account after the server rejected its session. */
    async reject(): Promise<void> {
        const { scope } = this;
        this.replace(null);
        this.deps.marker.clear();
        if (!scope) return;
        const { storage, now } = this.deps;
        const profile = await storage.readProfile(scope);
        if (!profile || profile.rejectedAt !== null) return;
        await storage.writeProfile({ ...profile, rejectedAt: now() });
    }

    /** Reads what a sign-out would delete. A failed read proves nothing. */
    async readContents(): Promise<DeviceContents> {
        const { scope } = this;
        if (!scope) return "empty";
        const { storage } = this.deps;
        const count = async (): Promise<DeviceContents> => {
            const rows = await Promise.all([
                storage.listFiles(scope),
                storage.listTransfers(scope),
                storage.listPlays(scope),
            ]);
            return rows.some((list) => list.length > 0) ? "music" : "empty";
        };
        return Promise.race([
            count().catch(() => "unknown" as const),
            timeoutAfter(CONTENTS_TIMEOUT_MS),
        ]);
    }

    /** Locks the account's music after a sign-out, or deletes it on request. */
    async signOut(removeFiles: boolean): Promise<void> {
        const { scope } = this;
        this.replace(null);
        this.deps.marker.clear();
        if (scope && removeFiles) await this.deps.storage.deleteScope(scope);
    }
}
