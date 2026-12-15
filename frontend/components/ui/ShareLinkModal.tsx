"use client";

import { useEffect, useState } from "react";
import { Copy, Link2, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { api, type ShareLinkRecord } from "@/lib/api";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    buildAbsoluteShareUrl,
    type ShareResourceType,
} from "@/lib/shareLinks";
import { Button } from "./Button";
import { Modal } from "./Modal";

function hasExpired(value: string | null, now: number) {
    return value !== null && value !== "" && !(Date.parse(value) > now);
}

// Wake at the nearest deadline. Long expiries outlive a single browser timer.
function useExpiryClock(open: boolean, deadlines: (string | null)[]) {
    const [now, setNow] = useState(Date.now);
    const next = deadlines.reduce<number>((soonest, value) => {
        const time = value ? Date.parse(value) : NaN;
        return time > now ? Math.min(time, soonest) : soonest;
    }, Infinity);
    useEffect(() => {
        if (!open || !Number.isFinite(next)) return;
        const update = () => setNow(Date.now());
        const delay = Math.min(2_147_483_647, Math.max(0, next - Date.now()));
        const timer = setTimeout(update, delay);
        document.addEventListener("visibilitychange", update);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", update);
        };
    }, [open, next, now]);
    return { now, updateClock: () => setNow(Date.now()) };
}

interface ShareLinkModalProps {
    isOpen: boolean;
    onClose: () => void;
    resourceType: ShareResourceType;
    resourceId: string;
    resourceName: string;
}

/** Open the owner dialog with isolated state for each shared resource. */
export function ShareLinkModal(props: ShareLinkModalProps) {
    if (!props.isOpen) return null;
    return (
        <ShareLinkDialog
            key={`${props.resourceType}:${props.resourceId}`}
            {...props}
        />
    );
}

function useOwnedShareLinks(
    resourceType: ShareResourceType,
    resourceId: string,
) {
    const [createdLink, setCreatedLink] = useState<ShareLinkRecord | null>(
        null,
    );
    const [existingLinks, setExistingLinks] = useState<ShareLinkRecord[]>([]);
    const [isLoadingLinks, setIsLoadingLinks] = useState(Boolean(resourceId));
    const [revision, setRevision] = useState(0);
    const refresh = () => {
        setIsLoadingLinks(true);
        setRevision((current) => current + 1);
    };

    useEffect(() => {
        if (!resourceId) return;
        const controller = new AbortController();
        const { signal } = controller;
        void api
            .listShareLinks(signal)
            .then((links) => {
                if (signal.aborted) return;
                const owned = links.filter(
                    (link) =>
                        link.resourceType === resourceType &&
                        link.resourceId === resourceId &&
                        !link.revoked,
                );
                setExistingLinks(owned);
                setCreatedLink((current) =>
                    current && owned.some((link) => link.id === current.id)
                        ? current
                        : null,
                );
            })
            .catch(() => {
                if (signal.aborted) return;
                sharedFrontendLogger
                    .child("ShareLinks")
                    .error("Failed to load share links");
                toast.error("Failed to load existing share links");
            })
            .finally(() => {
                if (!signal.aborted) setIsLoadingLinks(false);
            });
        return () => controller.abort();
    }, [resourceId, resourceType, revision]);

    return {
        createdLink,
        setCreatedLink,
        existingLinks,
        setExistingLinks,
        isLoadingLinks,
        refresh,
    };
}

function ShareLinkDialog({
    isOpen,
    onClose,
    resourceType,
    resourceId,
    resourceName,
}: ShareLinkModalProps) {
    const [expiresAt, setExpiresAt] = useState("");
    const [maxPlays, setMaxPlays] = useState("");
    const [isSubmitting, setIsSubmitting] = useState(false);
    const {
        createdLink,
        setCreatedLink,
        existingLinks,
        setExistingLinks,
        isLoadingLinks,
        refresh,
    } = useOwnedShareLinks(resourceType, resourceId);
    const [revokingId, setRevokingId] = useState<string | null>(null);

    const { now, updateClock } = useExpiryClock(isOpen, [
        expiresAt,
        createdLink?.expiresAt ?? null,
        ...existingLinks.map((link) => link.expiresAt),
    ]);
    const invalidExpiry = hasExpired(expiresAt, now);
    const activeLinks = existingLinks.filter(
        (link) => !hasExpired(link.expiresAt, now),
    );
    const activeCreated =
        createdLink && !hasExpired(createdLink.expiresAt, now)
            ? createdLink
            : null;

    const resourceLabel = resourceType;

    const handleCreate = async () => {
        if (hasExpired(expiresAt, Date.now())) {
            updateClock();
            return;
        }
        try {
            setIsSubmitting(true);
            const response = await api.createShareLink({
                resourceType,
                resourceId,
                expiresAt: expiresAt
                    ? new Date(expiresAt).toISOString()
                    : undefined,
                maxPlays: maxPlays ? Number(maxPlays) : undefined,
            });
            setCreatedLink(response);
            setExpiresAt("");
            updateClock();
            setExistingLinks((current) => [
                response,
                ...current.filter((link) => link.id !== response.id),
            ]);
            toast.success(`Share link created for ${resourceLabel}`);
        } catch {
            sharedFrontendLogger
                .child("ShareLinks")
                .error("Failed to create share link");
            toast.error(`Failed to create ${resourceLabel} share link`);
        } finally {
            setIsSubmitting(false);
        }
    };

    const copyLinkToClipboard = async (link: ShareLinkRecord) => {
        if (hasExpired(link.expiresAt, Date.now())) {
            updateClock();
            toast.error("This link has expired");
            return;
        }
        const url = buildAbsoluteShareUrl(
            link.accessPath,
            window.location.origin,
        );
        try {
            await navigator.clipboard.writeText(url);
            toast.success("Share link copied");
        } catch {
            sharedFrontendLogger
                .child("ShareLinks")
                .error("Failed to copy share link");
            toast.error("Failed to copy share link");
        }
    };

    const handleRevoke = async (id: string) => {
        try {
            setRevokingId(id);
            await api.revokeShareLink(id);
            setCreatedLink((current) => (current?.id === id ? null : current));
            setExistingLinks((current) =>
                current.filter((link) => link.id !== id),
            );
            toast.success("Share link revoked");
        } catch {
            sharedFrontendLogger
                .child("ShareLinks")
                .error("Failed to revoke share link");
            toast.error("Failed to revoke share link");
        } finally {
            setRevokingId(null);
        }
    };

    const formatLinkMeta = (link: ShareLinkRecord) => {
        const meta: string[] = [];
        if (link.expiresAt) {
            meta.push(`Expires ${new Date(link.expiresAt).toLocaleString()}`);
        } else {
            meta.push("No expiry");
        }

        if (link.maxPlays !== null) {
            meta.push(`${link.playCount}/${link.maxPlays} plays`);
        } else {
            meta.push(`${link.playCount} plays`);
        }

        return meta.join(" • ");
    };

    const createDisabled =
        invalidExpiry ||
        isLoadingLinks ||
        isSubmitting ||
        !resourceId ||
        (maxPlays.trim().length > 0 && Number(maxPlays) <= 0);

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={`Share ${resourceType === "album" ? "Album" : resourceType === "playlist" ? "Playlist" : "Track"}`}
            className="max-w-lg"
        >
            <div className="space-y-4">
                <div className="rounded-lg border border-white/10 bg-white/[0.03] p-4">
                    <div className="flex items-start gap-3">
                        <div className="mt-0.5 rounded-full bg-brand/15 p-2 text-brand">
                            <Link2 className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                            <p className="text-sm font-medium text-white">
                                {resourceName}
                            </p>
                            <p className="mt-1 text-sm text-gray-400">
                                Create a shareable link for this {resourceLabel}
                                . You can optionally limit how long it works and
                                how many times it can be used.
                            </p>
                        </div>
                    </div>
                </div>

                {!activeCreated ? (
                    <div className="space-y-4">
                        <div>
                            <label
                                htmlFor="share-link-expires-at"
                                className="mb-2 block text-sm font-medium text-gray-300"
                            >
                                Expires at
                            </label>
                            <input
                                id="share-link-expires-at"
                                type="datetime-local"
                                aria-invalid={invalidExpiry}
                                aria-describedby={
                                    invalidExpiry
                                        ? "share-link-expiry-error"
                                        : undefined
                                }
                                value={expiresAt}
                                onChange={(event) => {
                                    updateClock();
                                    setExpiresAt(event.target.value);
                                }}
                                className="w-full rounded-lg border border-white/10 bg-white/5 px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-brand/50"
                                style={{ colorScheme: "dark" }}
                            />
                            {invalidExpiry && (
                                <p
                                    id="share-link-expiry-error"
                                    role="alert"
                                    className="mt-2 text-sm text-red-400"
                                >
                                    Choose an expiry in the future.
                                </p>
                            )}
                            <p className="mt-2 text-xs text-gray-400">
                                Leave empty to keep the link active until you
                                revoke it.
                            </p>
                        </div>

                        <div>
                            <label
                                htmlFor="share-link-max-plays"
                                className="mb-2 block text-sm font-medium text-gray-300"
                            >
                                Max plays
                            </label>
                            <input
                                id="share-link-max-plays"
                                type="number"
                                min="1"
                                step="1"
                                inputMode="numeric"
                                value={maxPlays}
                                onChange={(event) =>
                                    setMaxPlays(event.target.value)
                                }
                                placeholder="Unlimited"
                                className="w-full rounded-lg border border-white/10 bg-white/5 px-4 py-3 text-white placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-brand/50"
                            />
                            <p className="mt-2 text-xs text-gray-400">
                                Leave empty to allow unlimited opens.
                            </p>
                        </div>

                        <div className="flex justify-end gap-3">
                            <Button variant="ghost" onClick={onClose}>
                                Cancel
                            </Button>
                            <Button
                                variant="primary"
                                onClick={() => void handleCreate()}
                                isLoading={isSubmitting}
                                disabled={createDisabled}
                            >
                                Create link
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="space-y-4">
                        <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/10 p-3 text-sm text-emerald-200">
                            Your share link is ready.
                        </div>
                        <div>
                            <label
                                htmlFor="share-link-output"
                                className="mb-2 block text-sm font-medium text-gray-300"
                            >
                                Share link
                            </label>
                            <div className="flex gap-2">
                                <input
                                    id="share-link-output"
                                    readOnly
                                    value={buildAbsoluteShareUrl(
                                        activeCreated.accessPath,
                                        window.location.origin,
                                    )}
                                    className="min-w-0 flex-1 rounded-lg border border-white/10 bg-white/5 px-4 py-3 text-white focus:outline-none"
                                />
                                <Button
                                    variant="secondary"
                                    onClick={() =>
                                        void copyLinkToClipboard(activeCreated)
                                    }
                                >
                                    <Copy className="mr-2 h-4 w-4" />
                                    Copy
                                </Button>
                            </div>
                        </div>
                        <div className="flex justify-end gap-3">
                            <Button variant="ghost" onClick={onClose}>
                                Close
                            </Button>
                        </div>
                    </div>
                )}

                <div className="rounded-lg border border-white/10 bg-white/[0.02] p-4">
                    <div className="mb-3 flex items-center justify-between gap-3">
                        <div>
                            <h3 className="text-sm font-medium text-white">
                                Existing share links
                            </h3>
                            <p className="mt-1 text-xs text-gray-400">
                                Revoke links you no longer want to keep active.
                            </p>
                        </div>
                        <Button
                            variant="ghost"
                            onClick={refresh}
                            disabled={
                                isLoadingLinks ||
                                isSubmitting ||
                                Boolean(revokingId) ||
                                !resourceId
                            }
                        >
                            Refresh
                        </Button>
                    </div>

                    {isLoadingLinks ? (
                        <div className="flex items-center gap-2 text-sm text-gray-400">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            Loading share links...
                        </div>
                    ) : activeLinks.length === 0 ? (
                        <p className="text-sm text-gray-400">
                            No active share links for this {resourceLabel} yet.
                        </p>
                    ) : (
                        <div className="space-y-3">
                            {activeLinks.map((link) => {
                                const absoluteUrl = buildAbsoluteShareUrl(
                                    link.accessPath,
                                    window.location.origin,
                                );
                                return (
                                    <div
                                        key={link.id}
                                        className="rounded-lg border border-white/10 bg-black/20 p-3"
                                    >
                                        <div className="flex items-start justify-between gap-3">
                                            <div className="min-w-0 flex-1">
                                                <p className="truncate text-sm text-white">
                                                    {absoluteUrl}
                                                </p>
                                                <p className="mt-1 text-xs text-gray-400">
                                                    {formatLinkMeta(link)}
                                                </p>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Button
                                                    variant="secondary"
                                                    onClick={() =>
                                                        void copyLinkToClipboard(
                                                            link,
                                                        )
                                                    }
                                                >
                                                    <Copy className="mr-2 h-4 w-4" />
                                                    Copy
                                                </Button>
                                                <Button
                                                    variant="danger"
                                                    onClick={() =>
                                                        void handleRevoke(
                                                            link.id,
                                                        )
                                                    }
                                                    disabled={
                                                        revokingId === link.id
                                                    }
                                                >
                                                    {revokingId === link.id ? (
                                                        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                                                    ) : (
                                                        <Trash2 className="mr-2 h-4 w-4" />
                                                    )}
                                                    Revoke
                                                </Button>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </Modal>
    );
}
