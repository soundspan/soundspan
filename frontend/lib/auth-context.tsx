"use client";

import {
    createContext,
    useContext,
    useEffect,
    useState,
    useSyncExternalStore,
    ReactNode,
    useMemo,
    useRef,
    useCallback,
} from "react";
import { useRouter, usePathname } from "next/navigation";
import {
    api,
    isSessionRejection,
    SESSION_EXPIRED_EVENT,
    type SessionExpiry,
} from "./api";
import {
    acceptServerSession,
    deviceDeadline,
    endDeviceSession,
    expireDeviceAccess,
    isServerFailure,
    lockRejectedAccount,
    unlockOfflineAccount,
} from "./offlineAuth";
import { setOfflineLibrary } from "./deviceLibrary/connection";
import { DEVICE_LIBRARY_PATH } from "./deviceLibrary/accountKey";
import { searchMatchStore } from "./searchMatchStore";
import { getQueryClient } from "@/lib/query-client";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";

interface User {
    id: string;
    username: string;
    displayName?: string | null;
    email?: string | null;
    role: string;
    onboardingComplete?: boolean;
}

interface AuthContextType {
    /** True only after the server confirmed the session. */
    isAuthenticated: boolean;
    /** True while saved music plays without a server. `user` is the owner. */
    isOfflineLibrary: boolean;
    /** True when the offline page opened, but nothing may be shown. */
    isOfflineLocked: boolean;
    isLoading: boolean;
    user: User | null;
    login: (
        username: string,
        password: string,
        token?: string,
    ) => Promise<void>;
    /**
     * Signs out. Saved music stays locked unless the listener removes it. The
     * sign-out always completes. False when that removal failed.
     */
    logout: (options?: { removeDeviceFiles?: boolean }) => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const publicPaths = ["/login", "/register", "/onboarding", "/sync"];
const publicPrefixes = ["/share/"];

function isPublicPath(path: string): boolean {
    return (
        publicPaths.includes(path) ||
        publicPrefixes.some((prefix) => path.startsWith(prefix))
    );
}

function acceptRedirectToken() {
    const token = new URLSearchParams(window.location.search).get("token");
    if (!token) return;
    getQueryClient().clear();
    searchMatchStore.clear();
    api.setToken(token);
    window.history.replaceState({}, "", window.location.pathname);
}

async function signedOutDestination(signal: AbortSignal) {
    try {
        const status = await api.request<{ hasAccount: boolean }>(
            "/onboarding/status",
            { signal },
        );
        return status.hasAccount ? "/login" : "/onboarding";
    } catch {
        // Preserve the login fallback if the onboarding check is unavailable.
        return "/login";
    }
}

type Connection = "online" | "offline" | "locked";

/** A server that hangs must not keep saved music locked for long. */
const OFFLINE_UNLOCK_DELAY_MS = 5_000;
const RECONNECT_INTERVAL_MS = 30_000;
/** A sleeping device stops timers, so the clock is read regularly. */
const DEADLINE_CHECK_MS = 60 * 60 * 1000;

/**
 * Calls `onExpired` when the server has not confirmed the open saved music for
 * too long. It runs in every state, because a tab that signed in online can
 * lose the network later.
 */
function useDeviceDeadline(onExpired: () => void) {
    const checkedAt = useSyncExternalStore(
        deviceDeadline.subscribe,
        deviceDeadline.getCheckedAt,
        () => null,
    );
    useEffect(() => {
        if (checkedAt === null) return;
        let timer: ReturnType<typeof setTimeout>;
        const check = () => {
            clearTimeout(timer);
            const remainingMs = deviceDeadline.remainingMs();
            if (remainingMs === null) return;
            if (remainingMs === 0) return onExpired();
            timer = setTimeout(check, Math.min(remainingMs, DEADLINE_CHECK_MS));
        };
        check();
        document.addEventListener("visibilitychange", check);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", check);
        };
    }, [checkedAt, onExpired]);
}

/** Calls `onReconnect` whenever a check of the server can succeed again. */
function useReconnect(isWaiting: boolean, onReconnect: () => void) {
    useEffect(() => {
        if (!isWaiting) return;
        const onVisible = () => {
            if (!document.hidden) onReconnect();
        };
        const interval = setInterval(onVisible, RECONNECT_INTERVAL_MS);
        window.addEventListener("online", onReconnect);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearInterval(interval);
            window.removeEventListener("online", onReconnect);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [isWaiting, onReconnect]);
}

/**
 * Renders the AuthProvider component.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [connection, setConnectionState] = useState<Connection>("online");
    /** The connection right now, ahead of the next render. */
    const liveConnection = useRef<Connection>("online");
    const [user, setUser] = useState<User | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const router = useRouter();
    const pathname = usePathname();

    const startup = useRef<AbortController | null>(null);

    const finishStartup = useCallback(() => {
        startup.current?.abort();
        setIsLoading(false);
    }, []);

    const setConnection = useCallback((next: Connection) => {
        liveConnection.current = next;
        setOfflineLibrary(next === "offline");
        setConnectionState(next);
    }, []);

    const enterOffline = useCallback(
        async (signal: AbortSignal) => {
            const account = await unlockOfflineAccount();
            if (signal.aborted || !account?.isCurrent()) return false;
            setConnection("offline");
            setUser(account.user);
            setIsLoading(false);
            return true;
        },
        [setConnection],
    );

    const acceptUser = useCallback(
        (userData: User) => {
            const wasOffline = liveConnection.current !== "online";
            acceptServerSession(userData.id);
            setConnection("online");
            setUser(userData);
            setIsAuthenticated(true);
            // Queries that failed without a server must run again.
            if (wasOffline) void getQueryClient().invalidateQueries();
        },
        [setConnection],
    );

    useEffect(() => {
        const controller = new AbortController();
        startup.current = controller;
        const { signal } = controller;
        acceptRedirectToken();
        const isPublic = isPublicPath(pathname);
        const unlock = isPublic
            ? undefined
            : setTimeout(
                  () => void enterOffline(signal),
                  OFFLINE_UNLOCK_DELAY_MS,
              );
        const signOutAfter = async (error: unknown) => {
            setConnection("online");
            setIsAuthenticated(false);
            setUser(null);
            if (isPublic) return;
            // Without a server, a redirect would reload this same page.
            if (isServerFailure(error) && pathname === DEVICE_LIBRARY_PATH) {
                setConnection("locked");
                return;
            }
            const destination = await signedOutDestination(signal);
            if (!signal.aborted) router.push(destination);
        };
        const handleFailure = async (error: unknown) => {
            if (isServerFailure(error) && !isPublic) {
                if (liveConnection.current === "offline") return;
                if (await enterOffline(signal)) return;
                if (signal.aborted) return;
            }
            await signOutAfter(error);
        };
        const checkAuth = async () => {
            try {
                const userData = await api.getCurrentUser(signal);
                clearTimeout(unlock);
                if (signal.aborted) return;
                acceptUser(userData);
                if (
                    userData.onboardingComplete === false &&
                    pathname !== "/onboarding"
                ) {
                    router.push("/onboarding");
                } else if (
                    userData.onboardingComplete &&
                    pathname === "/onboarding"
                ) {
                    router.push("/");
                }
            } catch (error) {
                clearTimeout(unlock);
                if (!signal.aborted) await handleFailure(error);
            } finally {
                if (!signal.aborted) setIsLoading(false);
            }
        };
        void checkAuth();
        return () => {
            clearTimeout(unlock);
            controller.abort();
        };
        // Authentication is checked on mount, not on each navigation.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const login = useCallback(
        async (username: string, password: string, token?: string) => {
            try {
                const userData = await api.login(username, password, token);

                // Check if 2FA is required
                if (userData.requires2FA) {
                    // Don't set user or redirect, just throw an error to trigger 2FA UI
                    throw new Error("2FA token required");
                }

                finishStartup();
                getQueryClient().clear();
                searchMatchStore.clear();
                acceptUser(userData);

                // Redirect based on onboarding status
                if (userData.onboardingComplete === false) {
                    router.push("/onboarding");
                } else {
                    router.push("/");
                }
            } catch (error: unknown) {
                sharedFrontendLogger.child("Auth").error("Login failed");
                throw error;
            }
        },
        [router, finishStartup, acceptUser],
    );

    const clearLocalUser = useCallback(() => {
        setConnection("online");
        setIsAuthenticated(false);
        setUser(null);
        getQueryClient().clear();
        searchMatchStore.clear();
    }, [setConnection]);

    const reconnect = useCallback(async () => {
        try {
            const userData = await api.getCurrentUser();
            // A sign-out or a rejection can finish before this answer.
            if (liveConnection.current === "online") return;
            acceptUser(userData);
        } catch (error) {
            // A rejected session already ended through its event. This is a
            // page without tokens. Any other failure is checked again.
            if (liveConnection.current === "online") return;
            if (!isSessionRejection(error)) return;
            clearLocalUser();
            router.push("/login");
        }
    }, [router, acceptUser, clearLocalUser]);

    const expireAccess = useCallback(() => {
        expireDeviceAccess();
        clearLocalUser();
        setConnection("locked");
        // A device that slept for weeks can still reach its server.
        void reconnect();
    }, [clearLocalUser, setConnection, reconnect]);

    useDeviceDeadline(expireAccess);
    useReconnect(connection !== "online", reconnect);

    const logout = useCallback(
        async ({ removeDeviceFiles = false } = {}) => {
            const deviceSession = endDeviceSession(removeDeviceFiles);
            // The JWT logout endpoint acknowledges sign-out but holds no server session.
            const pending = api.logout();
            finishStartup();
            clearLocalUser();
            router.push("/login");
            const isMusicSettled = await deviceSession;
            try {
                await pending;
            } catch {
                sharedFrontendLogger
                    .child("Auth")
                    .warn(
                        "Local sign-out completed without server acknowledgement",
                    );
            }
            return isMusicSettled;
        },
        [router, clearLocalUser, finishStartup],
    );

    useEffect(() => {
        // A proxy that ended the session locks the music. Only soundspan can
        // start the time after which it is deleted.
        const lockMusic = ({ isRejected }: SessionExpiry) =>
            void (isRejected ? lockRejectedAccount() : endDeviceSession(false));
        // The first token refresh can end before this listener exists.
        const missed = api.getSessionExpiry();
        if (missed) lockMusic(missed);
        const handleSessionExpired = (event: Event) => {
            lockMusic((event as CustomEvent<SessionExpiry>).detail);
            clearLocalUser();
            if (!isPublicPath(window.location.pathname)) {
                router.push("/login");
            }
        };
        const handleStorage = (event: StorageEvent) => {
            if (
                event.storageArea !== localStorage ||
                (event.key !== "auth_token" && event.key !== null)
            )
                return;
            // Login removes the old key first. Rotation updates it in place.
            if (event.newValue && event.oldValue) {
                // A queued rotation may precede a later sign-out or account switch.
                if (event.newValue !== localStorage.getItem("auth_token"))
                    return;
                if (event.oldValue === api.getToken()) {
                    void api.initToken();
                    return;
                }
            }
            clearLocalUser();
            window.location.reload();
        };
        window.addEventListener(SESSION_EXPIRED_EVENT, handleSessionExpired);
        window.addEventListener("storage", handleStorage);
        return () => {
            window.removeEventListener(
                SESSION_EXPIRED_EVENT,
                handleSessionExpired,
            );
            window.removeEventListener("storage", handleStorage);
        };
    }, [router, clearLocalUser]);

    // Memoize context value to prevent unnecessary re-renders
    const contextValue = useMemo(
        () => ({
            isAuthenticated,
            isOfflineLibrary: connection === "offline",
            isOfflineLocked: connection === "locked",
            isLoading,
            user,
            login,
            logout,
        }),
        [isAuthenticated, connection, isLoading, user, login, logout],
    );

    return (
        <AuthContext.Provider value={contextValue}>
            {children}
        </AuthContext.Provider>
    );
}

/**
 * Executes useAuth.
 */
export function useAuth() {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error("useAuth must be used within an AuthProvider");
    }
    return context;
}
