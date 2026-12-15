"use client";

import {
    createContext,
    useContext,
    useEffect,
    useState,
    ReactNode,
    useMemo,
    useRef,
    useCallback,
} from "react";
import { useRouter, usePathname } from "next/navigation";
import { api } from "./api";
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
    isAuthenticated: boolean;
    isLoading: boolean;
    user: User | null;
    login: (
        username: string,
        password: string,
        token?: string,
    ) => Promise<void>;
    logout: () => Promise<void>;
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

/**
 * Renders the AuthProvider component.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [user, setUser] = useState<User | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const router = useRouter();
    const pathname = usePathname();

    const startup = useRef<AbortController | null>(null);

    const finishStartup = useCallback(() => {
        startup.current?.abort();
        setIsLoading(false);
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        startup.current = controller;
        const { signal } = controller;
        acceptRedirectToken();
        const checkAuth = async () => {
            try {
                const userData = await api.getCurrentUser(signal);
                if (signal.aborted) return;
                setUser(userData);
                setIsAuthenticated(true);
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
            } catch {
                if (signal.aborted) return;
                setIsAuthenticated(false);
                setUser(null);
                if (isPublicPath(pathname)) return;
                const destination = await signedOutDestination(signal);
                if (!signal.aborted) router.push(destination);
            } finally {
                if (!signal.aborted) setIsLoading(false);
            }
        };
        void checkAuth();
        return () => controller.abort();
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
                setUser(userData);
                setIsAuthenticated(true);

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
        [router, finishStartup],
    );

    const clearLocalUser = useCallback(() => {
        setIsAuthenticated(false);
        setUser(null);
        getQueryClient().clear();
    }, []);

    const logout = useCallback(async () => {
        // The JWT logout endpoint acknowledges sign-out but holds no server session.
        const pending = api.logout();
        finishStartup();
        clearLocalUser();
        router.push("/login");
        try {
            await pending;
        } catch {
            sharedFrontendLogger
                .child("Auth")
                .warn(
                    "Local sign-out completed without server acknowledgement",
                );
        }
    }, [router, clearLocalUser, finishStartup]);

    useEffect(() => {
        const handleSessionExpired = () => {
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
        window.addEventListener("auth:session-expired", handleSessionExpired);
        window.addEventListener("storage", handleStorage);
        return () => {
            window.removeEventListener(
                "auth:session-expired",
                handleSessionExpired,
            );
            window.removeEventListener("storage", handleStorage);
        };
    }, [router, clearLocalUser]);

    // Memoize context value to prevent unnecessary re-renders
    const contextValue = useMemo(
        () => ({
            isAuthenticated,
            isLoading,
            user,
            login,
            logout,
        }),
        [isAuthenticated, isLoading, user, login, logout],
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
