"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Copy } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { api } from "@/lib/api";
import type { AppPasswordMetadata, CreatedAppPassword } from "@/lib/api/auth";
import { createFrontendLogger } from "@/lib/logger";
import { formatDate } from "@/utils/formatTime";

const logger = createFrontendLogger("Settings.AppPasswordsPanel");

interface SecretDisplayProps {
    credential: CreatedAppPassword;
    onDismiss: () => void;
}

function SecretDisplay({ credential, onDismiss }: SecretDisplayProps) {
    const [feedback, setFeedback] = useState<
        "idle" | "copying" | "copied" | "failed"
    >("idle");
    async function copy() {
        setFeedback("copying");
        try {
            await navigator.clipboard.writeText(credential.secret);
            setFeedback("copied");
        } catch {
            logger.error("Failed to copy app password");
            setFeedback("failed");
        }
    }
    return (
        <div className="space-y-3 rounded-lg border border-yellow-700/50 bg-yellow-900/20 p-4">
            <h4 className="text-sm font-medium text-yellow-200">
                Your new app password
            </h4>
            <div className="flex items-center gap-2">
                <input
                    aria-label="New app password"
                    readOnly
                    value={credential.secret}
                    className="min-w-0 flex-1 rounded border border-yellow-700/50 bg-black/50 px-3 py-2 font-mono text-sm text-white"
                />
                <button
                    type="button"
                    disabled={feedback === "copying"}
                    onClick={() => void copy()}
                    className="inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-1.5 text-sm font-medium text-black"
                >
                    <Copy className="h-4 w-4" />
                    {feedback === "copied" ? "Copied!" : "Copy"}
                </button>
            </div>
            {feedback === "failed" && (
                <p role="alert" className="text-sm text-red-400">
                    Failed to copy app password
                </p>
            )}
            <p className="text-xs text-yellow-200">
                Save it now. You won&apos;t see this again.
            </p>
            <div className="flex justify-end">
                <button
                    type="button"
                    onClick={onDismiss}
                    className="text-sm text-gray-400 hover:text-white"
                >
                    Dismiss
                </button>
            </div>
        </div>
    );
}

interface AppPasswordRowProps {
    credential: AppPasswordMetadata;
    onRevoked: (id: string) => void;
}

function AppPasswordRow({ credential, onRevoked }: AppPasswordRowProps) {
    const dialog = useAppPasswordRevocation(credential.id, onRevoked);
    return (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-white/5 bg-white/[0.03] p-4">
            <div>
                <p className="text-sm font-medium text-white">
                    {credential.displayName}
                </p>
                <p className="mt-0.5 text-xs text-gray-400">
                    Created {formatDate(credential.createdAt)} · Last used{" "}
                    {credential.lastUsedAt
                        ? formatDate(credential.lastUsedAt)
                        : "Never"}
                </p>
                {!dialog.open && dialog.error && (
                    <p role="alert" className="text-sm text-red-400">
                        {dialog.error}
                    </p>
                )}
            </div>
            <button
                type="button"
                onClick={dialog.show}
                disabled={dialog.revoking}
                className="text-sm text-red-400 hover:text-red-300"
            >
                {dialog.revoking ? "Revoking..." : "Revoke"}
            </button>
            {dialog.open && (
                <RevokeModal
                    credential={credential}
                    revoking={dialog.revoking}
                    error={dialog.error}
                    onClose={dialog.close}
                    onConfirm={() => void dialog.revoke()}
                />
            )}
        </div>
    );
}

interface AppPasswordFormProps {
    displayName: string;
    creating: boolean;
    ready: boolean;
    onDisplayNameChange: (value: string) => void;
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

function AppPasswordForm({
    displayName,
    creating,
    ready,
    onDisplayNameChange,
    onSubmit,
}: AppPasswordFormProps) {
    return (
        <form onSubmit={onSubmit} className="flex items-end gap-3">
            <div className="min-w-0 flex-1">
                <label
                    htmlFor="app-password-display-name"
                    className="mb-1.5 block text-sm text-gray-300"
                >
                    Name
                </label>
                <input
                    id="app-password-display-name"
                    value={displayName}
                    onChange={(event) =>
                        onDisplayNameChange(event.target.value)
                    }
                    maxLength={64}
                    placeholder="e.g. Phone or living room player"
                    className="w-full rounded-md border-0 bg-line-strong px-3 py-2 text-sm text-white outline-none placeholder:text-gray-400 focus:bg-line-muted"
                />
            </div>
            <button
                type="submit"
                disabled={!ready || !displayName.trim() || creating}
                className="rounded-full bg-white px-4 py-2 text-sm font-medium text-black hover:scale-105 disabled:opacity-50"
            >
                {creating ? "Creating..." : "Create app password"}
            </button>
        </form>
    );
}

interface AppPasswordListProps {
    credentials: AppPasswordMetadata[];
    loading: boolean;
    failed: boolean;
    retry: () => void;
    onRevoked: (id: string) => void;
}

function AppPasswordList({
    credentials,
    loading,
    failed,
    retry,
    onRevoked,
}: AppPasswordListProps) {
    if (loading) {
        return (
            <p className="text-sm text-gray-400">Loading app passwords...</p>
        );
    }
    if (failed)
        return (
            <div
                role="alert"
                className="flex items-center gap-3 text-sm text-red-400"
            >
                Failed to load app passwords
                <button
                    type="button"
                    onClick={retry}
                    className="text-white underline"
                >
                    Retry
                </button>
            </div>
        );
    if (credentials.length === 0) {
        return (
            <p className="text-sm text-gray-400">No app passwords created.</p>
        );
    }
    return credentials.map((credential) => (
        <AppPasswordRow
            key={credential.id}
            credential={credential}
            onRevoked={onRevoked}
        />
    ));
}

interface RevokeModalProps {
    credential: AppPasswordMetadata;
    revoking: boolean;
    error: string;
    onClose: () => void;
    onConfirm: () => void;
}

function RevokeModal({
    credential,
    revoking,
    error,
    onClose,
    onConfirm,
}: RevokeModalProps) {
    return (
        <Modal isOpen onClose={onClose} title="Revoke app password">
            <div className="space-y-4">
                <p className="text-sm text-gray-300">
                    Revoke {credential.displayName}? Apps using it will stop
                    connecting.
                </p>
                {error && (
                    <p role="alert" className="text-sm text-red-400">
                        {error}
                    </p>
                )}
                <div className="flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-2 text-sm text-gray-400 hover:text-white"
                    >
                        {revoking ? "Close" : "Cancel"}
                    </button>
                    <button
                        type="button"
                        onClick={onConfirm}
                        disabled={revoking}
                        className="rounded-full bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                        {revoking ? "Revoking..." : "Revoke"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

function useAppPasswordData() {
    const [credentials, setCredentials] = useState<AppPasswordMetadata[]>([]);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        void api
            .listAppPasswords(signal)
            .then(({ appPasswords }) => {
                if (!signal.aborted) setCredentials(appPasswords);
            })
            .catch(() => {
                if (signal.aborted) return;
                logger.error("Failed to load app passwords");
                setFailed(true);
            })
            .finally(() => {
                if (!signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [attempt]);
    function retry() {
        setLoading(true);
        setFailed(false);
        setAttempt((value) => value + 1);
    }
    return { credentials, setCredentials, loading, failed, retry };
}

function appPasswordMetadata(
    credential: CreatedAppPassword,
): AppPasswordMetadata {
    return {
        id: credential.id,
        displayName: credential.displayName,
        createdAt: credential.createdAt,
        lastUsedAt: credential.lastUsedAt,
    };
}

function creationError(error: unknown) {
    if (
        error instanceof Error &&
        error.message === "A maximum of 20 active app passwords is allowed"
    )
        return error.message;
    return "Failed to create app password. Reload to check the list before trying again.";
}

function useAppPasswordCreation(
    ready: boolean,
    addCredential: (credential: AppPasswordMetadata) => void,
) {
    const [displayName, setDisplayName] = useState("");
    const [created, setCreated] = useState<CreatedAppPassword | null>(null);
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState("");
    const pending = useRef(false);
    const create = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const name = displayName.trim();
        if (!ready || !name || pending.current) return;
        pending.current = true;
        setCreating(true);
        setError("");
        try {
            const result = await api.createAppPassword(name);
            setCreated(result.appPassword);
            addCredential(appPasswordMetadata(result.appPassword));
            setDisplayName("");
        } catch (failure) {
            setError(creationError(failure));
        } finally {
            pending.current = false;
            setCreating(false);
        }
    };
    const dismiss = (id: string) =>
        setCreated((value) => (value?.id === id ? null : value));
    return {
        displayName,
        setDisplayName,
        created,
        creating,
        error,
        create,
        dismiss,
    };
}

function useAppPasswordRevocation(
    id: string,
    removeCredential: (id: string) => void,
) {
    const [open, setOpen] = useState(false);
    const [revoking, setRevoking] = useState(false);
    const [error, setError] = useState("");
    const pending = useRef(false);
    const revoke = async () => {
        if (!open || pending.current) return;
        pending.current = true;
        setRevoking(true);
        setError("");
        try {
            await api.revokeAppPassword(id);
            removeCredential(id);
        } catch {
            setError("Failed to revoke app password");
        } finally {
            pending.current = false;
            setRevoking(false);
        }
    };
    const show = () => {
        setOpen(true);
        setError("");
    };
    const close = () => {
        setOpen(false);
        setError("");
    };
    return { open, show, revoking, error, revoke, close };
}

/** Renders app-password creation and revocation controls for OpenSubsonic clients. */
export function AppPasswordsPanel() {
    const data = useAppPasswordData();
    const ready = !data.loading && !data.failed;
    const creation = useAppPasswordCreation(ready, (credential) =>
        data.setCredentials((current) => [credential, ...current]),
    );
    const { created } = creation;
    function removeCredential(id: string) {
        creation.dismiss(id);
        data.setCredentials((current) =>
            current.filter((credential) => credential.id !== id),
        );
    }

    return (
        <div className="space-y-3 border-t border-white/5 pt-5">
            <div>
                <h3 className="text-sm font-medium text-white">
                    App passwords
                </h3>
                <p className="mt-0.5 text-xs text-gray-400">
                    Use app passwords in OpenSubsonic apps instead of your
                    account password.
                </p>
            </div>
            {created && (
                <SecretDisplay
                    key={created.id}
                    credential={created}
                    onDismiss={() => creation.dismiss(created.id)}
                />
            )}
            <AppPasswordForm
                ready={ready}
                displayName={creation.displayName}
                creating={creation.creating}
                onDisplayNameChange={creation.setDisplayName}
                onSubmit={(event) => void creation.create(event)}
            />
            {creation.error && (
                <p role="alert" className="text-sm text-red-400">
                    {creation.error}
                </p>
            )}
            <AppPasswordList
                credentials={data.credentials}
                loading={data.loading}
                failed={data.failed}
                retry={data.retry}
                onRevoked={removeCredential}
            />
        </div>
    );
}
