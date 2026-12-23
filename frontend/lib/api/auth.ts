import { parseSessionTokens, type ApiClientConstructor } from "./core";
import {
    readAppPasswordList,
    readAppPasswordRevocation,
    readCreatedPassword,
    type AppPasswordMetadata,
    type CreatedAppPassword,
} from "./appPasswords";

export type { AppPasswordMetadata, CreatedAppPassword } from "./appPasswords";

/** Public authentication capabilities returned by the backend. */
export interface AuthConfig {
    localLoginEnabled: boolean;
    oidcEnabled: boolean;
    oidcProviderName: string;
}

/** Safe metadata for an OIDC identity linked to the current user. */
export interface ExternalIdentity {
    id: string;
    provider: string;
    email: string | null;
    displayName: string | null;
    subjectHint: string;
    createdAt: string;
}

/** User fields returned after any successful login flow. */
export interface AuthenticatedUser {
    id: string;
    username: string;
    displayName?: string | null;
    role: string;
    requires2FA?: boolean;
    onboardingComplete?: boolean;
}

/** Credentials used to confirm an email-matched OIDC account link. */
export interface ConfirmOidcLinkPayload {
    linkToken: string;
    password: string;
    twoFactorToken?: string;
}

/** Invite details used to provision an OIDC-authenticated account. */
export interface RedeemOidcInvitePayload {
    inviteToken: string;
    inviteCode: string;
}

/** Challenge returned when account linking requires a local second factor. */
export interface RequiresTwoFactorResponse {
    requires2FA: true;
    message: string;
}

interface LoginResponse {
    token: string;
    refreshToken: string;
    user: AuthenticatedUser;
}

interface LocalLoginResponse extends Partial<AuthenticatedUser> {
    token?: string;
    refreshToken?: string;
    user?: AuthenticatedUser;
}

/** Add auth-domain operations to an API client base class. */
export function WithAuth<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class AuthApi extends Base {
        private async requestLogin<T extends object>(
            endpoint: string,
            payload: object,
        ): Promise<T> {
            const isCurrent = this.captureSession();
            const data = await this.post<T>(endpoint, payload);
            if (!isCurrent()) throw new Error("Session changed");
            if (!data || typeof data !== "object") {
                throw new Error("Invalid sign-in response");
            }
            if ("requires2FA" in data && data.requires2FA === true) return data;
            if ("token" in data) {
                const pair = parseSessionTokens(data);
                if (!pair) throw new Error("Invalid sign-in response");
                this.setToken(pair.token, pair.refreshToken);
            }
            return data;
        }

        async getOnboardingStatus(): Promise<{
            needsOnboarding: boolean;
            hasAccount: boolean;
        }> {
            return this.request<{
                needsOnboarding: boolean;
                hasAccount: boolean;
            }>("/onboarding/status", { silent404: true });
        }

        async login(
            username: string,
            password: string,
            token?: string,
        ): Promise<AuthenticatedUser> {
            const data = await this.requestLogin<LocalLoginResponse>(
                "/auth/login",
                { username, password, token },
            );

            // Return user data in consistent format
            if (data.user) {
                return data.user;
            }
            return {
                id: data.id || "",
                username: data.username || "",
                displayName: data.displayName,
                role: data.role || "",
                requires2FA: data.requires2FA,
                onboardingComplete: data.onboardingComplete,
            };
        }

        /** Loads public local-login and OIDC capability flags. */
        async getAuthConfig(): Promise<AuthConfig> {
            return this.request<AuthConfig>("/auth/config");
        }

        /** Starts an authenticated OIDC link attempt and returns its navigation URL. */
        async startOidcLink(): Promise<{ redirectUrl: string }> {
            return this.request<{ redirectUrl: string }>(
                "/auth/oidc/link/start",
                {
                    method: "POST",
                    body: JSON.stringify({ responseMode: "json" }),
                },
            );
        }

        /** Lists OIDC identities linked to the current account. */
        async getExternalIdentities(): Promise<{
            identities: ExternalIdentity[];
        }> {
            return this.request<{ identities: ExternalIdentity[] }>(
                "/auth/identities",
            );
        }

        /** Unlinks one identity owned by the current account. */
        async unlinkExternalIdentity(id: string): Promise<{ message: string }> {
            return this.request<{ message: string }>(
                `/auth/identities/${encodeURIComponent(id)}`,
                { method: "DELETE" },
            );
        }

        /** Lists active app-password metadata without secret values. */
        async listAppPasswords(signal?: AbortSignal): Promise<{
            appPasswords: AppPasswordMetadata[];
        }> {
            const data = await this.request<unknown>("/auth/app-passwords", {
                signal,
            });
            return readAppPasswordList(data);
        }

        /** Creates an app password and returns its one-time plaintext secret. */
        async createAppPassword(
            displayName: string,
        ): Promise<{ appPassword: CreatedAppPassword }> {
            const data = await this.request<unknown>("/auth/app-passwords", {
                method: "POST",
                body: JSON.stringify({ displayName }),
            });
            return readCreatedPassword(data);
        }

        /** Revokes one app password owned by the current account. */
        async revokeAppPassword(id: string): Promise<{ message: string }> {
            const data = await this.request<unknown>(
                `/auth/app-passwords/${encodeURIComponent(id)}`,
                { method: "DELETE" },
            );
            return readAppPasswordRevocation(data);
        }

        /** Exchanges a one-time OIDC callback code and stores login tokens. */
        async exchangeOidcCode(code: string): Promise<AuthenticatedUser> {
            const response = await this.requestLogin<LoginResponse>(
                "/auth/oidc/exchange",
                { code },
            );
            return response.user;
        }

        /** Confirms an OIDC link and stores tokens unless 2FA is required. */
        async confirmOidcLink(
            payload: ConfirmOidcLinkPayload,
        ): Promise<AuthenticatedUser | RequiresTwoFactorResponse> {
            const response = await this.requestLogin<
                LoginResponse | RequiresTwoFactorResponse
            >("/auth/oidc/confirm-link", payload);
            return "requires2FA" in response ? response : response.user;
        }

        /** Redeems an invite for OIDC provisioning and stores login tokens. */
        async redeemOidcInvite(
            payload: RedeemOidcInvitePayload,
        ): Promise<AuthenticatedUser> {
            const response = await this.requestLogin<LoginResponse>(
                "/auth/oidc/redeem-invite",
                payload,
            );
            return response.user;
        }

        async register(fields: {
            inviteCode: string;
            username: string;
            displayName: string;
            password: string;
            confirmPassword: string;
            email: string;
        }) {
            return this.requestLogin<{
                token: string;
                refreshToken: string;
                user: {
                    id: string;
                    username: string;
                    displayName: string | null;
                    role: string;
                };
            }>("/auth/register", fields);
        }

        async createInviteCode(ttl: string, maxUses?: number) {
            return this.request<{
                id: string;
                code: string;
                expiresAt: string | null;
                maxUses: number;
                createdAt: string;
            }>("/auth/invite-codes", {
                method: "POST",
                body: JSON.stringify({ ttl, maxUses: maxUses ?? 1 }),
            });
        }

        async getInviteCodes() {
            return this.request<
                Array<{
                    id: string;
                    code: string;
                    status: "active" | "expired" | "exhausted" | "revoked";
                    maxUses: number;
                    useCount: number;
                    expiresAt: string | null;
                    createdAt: string;
                    createdBy: string;
                }>
            >("/auth/invite-codes");
        }

        async revokeInviteCode(id: string) {
            return this.request<{ message: string }>(
                `/auth/invite-codes/${id}`,
                {
                    method: "DELETE",
                },
            );
        }

        async logout() {
            const pending = this.request<void>("/auth/logout", {
                method: "POST",
                isReconnect: true,
            });
            // Clear the stored JWT token
            this.clearToken();
            return pending;
        }

        async getCurrentUser(signal?: AbortSignal) {
            return this.request<{
                id: string;
                username: string;
                displayName?: string | null;
                role: string;
                onboardingComplete?: boolean;
                enrichmentSettings?: { enabled: boolean; lastRun?: string };
                createdAt: string;
            }>("/auth/me", { signal, isReconnect: true });
        }

        async createApiKey(deviceName: string): Promise<{
            apiKey: string;
            name: string;
            createdAt: string;
            expiresAt: string;
            message: string;
        }> {
            return this.post("/api-keys", { deviceName });
        }

        async listApiKeys(): Promise<{
            apiKeys: Array<{
                id: string;
                name: string;
                createdAt: string;
                expiresAt: string;
                lastUsed: string | null;
            }>;
        }> {
            return this.get("/api-keys");
        }

        async revokeApiKey(id: string): Promise<{ message: string }> {
            return this.delete(`/api-keys/${id}`);
        }

        /**
         * Mint the short-lived, path-scoped cookie that lets this browser open
         * the Bull Board queue dashboard (admin only). Responds 204.
         */
        async createQueueDashboardSession(): Promise<void> {
            await this.request<void>("/admin/queues/session", {
                method: "POST",
            });
        }

        /** Clear the queue dashboard cookie before it expires. Responds 204. */
        async closeQueueDashboardSession(): Promise<void> {
            await this.request<void>("/admin/queues/session", {
                method: "DELETE",
            });
        }
    }
    return AuthApi;
}
