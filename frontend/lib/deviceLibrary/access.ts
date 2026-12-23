import { remainingOfflineAccess, toScopeKey, type DeviceScope } from "./scope";
import { DEFAULT_BUDGET_BYTES } from "./transferPolicy";
import { DeviceStorageFullError, type DeviceStorage } from "./storage";
import type { DeviceProfile } from "./types";

/** Account fields that the app needs to run without the server. */
export type DeviceUser = DeviceProfile["user"];

/** An account that may use its saved music without the server. */
export interface OfflineAccount {
    user: DeviceUser;
    scope: string;
    remainingMs: number;
}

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
}

function createProfile(
    scope: string,
    user: DeviceUser,
    checkedAt: number,
): DeviceProfile {
    return {
        scope,
        user,
        checkedAt,
        rejectedAt: null,
        budgetBytes: DEFAULT_BUDGET_BYTES,
        quality: "high",
    };
}

/**
 * Decides who may use saved music without the server. A failed storage call
 * means no offline access. It never blocks a normal sign-in.
 */
export function createDeviceAccess({
    storage,
    marker,
    now,
}: AccessDependencies) {
    let activeScope: string | null = null;

    return {
        /** Records that the server just confirmed this account. */
        async confirm(scope: DeviceScope, user: DeviceUser): Promise<string> {
            const key = toScopeKey(scope);
            activeScope = key;
            marker.write(key);
            const known = await storage.readProfile(key);
            const { id, username, displayName, role } = user;
            const profile = createProfile(
                key,
                { id, username, displayName, role },
                now(),
            );
            const confirmed = {
                ...profile,
                budgetBytes: known?.budgetBytes ?? profile.budgetBytes,
                quality: known?.quality ?? profile.quality,
            };
            try {
                await storage.writeProfile(confirmed);
            } catch (error) {
                // A full device must not lock music that is already saved.
                const isFull = error instanceof DeviceStorageFullError;
                if (!known || !isFull) throw error;
            }
            return key;
        },

        /**
         * Finds the account of the stored session if it may play offline. The
         * app calls it first, so a later rejection knows which account to lock.
         */
        async findOfflineAccount(): Promise<OfflineAccount | null> {
            const scope = marker.read();
            activeScope = scope;
            if (!scope) return null;
            const profile = await storage.readProfile(scope);
            if (!profile) return null;
            const remainingMs = remainingOfflineAccess(profile, now());
            if (remainingMs === 0) return null;
            const files = await storage.listFiles(scope);
            return files.length > 0
                ? { user: profile.user, scope, remainingMs }
                : null;
        },

        /** Locks the account after the server rejected its session. */
        async reject(): Promise<void> {
            const scope = activeScope;
            activeScope = null;
            marker.clear();
            if (!scope) return;
            const profile = await storage.readProfile(scope);
            if (!profile || profile.rejectedAt !== null) return;
            await storage.writeProfile({ ...profile, rejectedAt: now() });
        },

        /** Locks or deletes the account's music after an explicit sign-out. */
        async signOut(keepFiles: boolean): Promise<void> {
            const scope = activeScope;
            activeScope = null;
            marker.clear();
            if (scope && !keepFiles) await storage.deleteScope(scope);
        },
    };
}

export type DeviceAccess = ReturnType<typeof createDeviceAccess>;
