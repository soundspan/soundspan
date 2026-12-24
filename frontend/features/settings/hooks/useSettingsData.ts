import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useInlineStatus } from "@/components/ui/InlineStatus";
import { api } from "@/lib/api";
import { createFrontendLogger } from "@/lib/logger";
import { emitUserSettingsUpdated } from "@/lib/userSettingsEvents";
import { explorePreferences } from "@/lib/explorePreferences";
import type { RemoteProviderStatus } from "@/lib/providerStatus";
import { queryKeys } from "@/lib/queryKeys";
import type { UserSettings } from "../types";
import { shouldRetryFailedSettingsLoad } from "./settingsHydration";

const log = createFrontendLogger("Settings.useSettingsData");
type Draft = Partial<UserSettings>;
type Snapshot = {
    values: Confirmed;
    current: () => boolean;
};
type Confirmed = UserSettings & { userId: string };

function useRetry(
    enabled: boolean,
    last: { current: number },
    reload: () => Promise<void>,
) {
    useEffect(() => {
        if (!enabled) return;
        const retry = () => {
            if (
                !document.hidden &&
                shouldRetryFailedSettingsLoad(true, last.current)
            )
                void reload();
        };
        window.addEventListener("focus", retry);
        window.addEventListener("online", retry);
        document.addEventListener("visibilitychange", retry);
        return () => {
            window.removeEventListener("focus", retry);
            window.removeEventListener("online", retry);
            document.removeEventListener("visibilitychange", retry);
        };
    }, [enabled, last, reload]);
}

// Navigation can unmount a form while its POST is still running. A returning
// editor waits for that save, including its cache update, before reading again.
type PendingSave = {
    userId: string;
    current: () => boolean;
    done: Promise<Confirmed>;
};
const saving = new WeakMap<QueryClient, PendingSave>();

function activeSave(client: QueryClient, userId: string) {
    const pending = saving.get(client);
    return pending?.userId === userId && pending.current() ? pending : null;
}

async function readSettings(
    client: QueryClient,
    userId: string,
    current: () => boolean,
    signal: AbortSignal,
) {
    const pending = activeSave(client, userId);
    // Either outcome needs a fresh read. The submitting editor handles the error.
    if (pending) await Promise.allSettled([pending.done]);
    if (signal.aborted || !current()) return null;
    try {
        const values: Confirmed = await api.getSettings(signal);
        return values.userId === userId ? values : null;
    } catch {
        return null;
    }
}

function refreshPicture(
    previous: Snapshot | null,
    incoming: Snapshot,
): Snapshot {
    if (!previous || previous.current !== incoming.current) return incoming;
    return {
        ...previous,
        values: {
            ...previous.values,
            hasProfilePicture: incoming.values.hasProfilePicture,
        },
    };
}

function useSettingsRead(userId: string) {
    const client = useQueryClient();
    const [saved, setSaved] = useState<Snapshot | null>(null);
    const [failed, setFailed] = useState(false);
    const mounted = useRef(false);
    const owner = useRef<Snapshot["current"] | null>(null);
    const request = useRef<AbortController | null>(null);
    const last = useRef(0);
    const retire = useCallback((current: Snapshot["current"]) => {
        if (owner.current !== current) return;
        request.current?.abort();
        owner.current = null;
        setSaved(null);
        setFailed(true);
    }, []);
    const loadSettings = useCallback(() => {
        if (!mounted.current) return Promise.resolve();
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        const current = (owner.current ??= api.captureSession());
        last.current = Date.now();
        return readSettings(client, userId, current, controller.signal).then(
            (values) => {
                if (controller.signal.aborted) return;
                request.current = null;
                if (!current()) return retire(current);
                if (values) {
                    setSaved((previous) =>
                        refreshPicture(previous, { values, current }),
                    );
                } else {
                    log.error("Could not load listener settings");
                }
                setFailed(!values);
            },
        );
    }, [client, userId, retire]);
    useEffect(() => {
        mounted.current = true;
        void loadSettings();
        return () => {
            mounted.current = false;
            request.current?.abort();
        };
    }, [loadSettings]);
    useRetry(failed, last, loadSettings);
    return { saved, setSaved, loadSettings, retire, loadError: failed };
}

async function publishPreferences(
    client: QueryClient,
    userId: string,
    saved: Confirmed,
    current: () => boolean,
) {
    const queryKey = queryKeys.userSettings(userId);
    // An older Explore read can otherwise restore a provider after an opt-out.
    await client.cancelQueries({ queryKey, exact: true });
    if (!current()) return;
    client.setQueryData(queryKey, explorePreferences(saved, userId));
    emitUserSettingsUpdated();
}

function refreshQuality(
    client: QueryClient,
    before: Confirmed,
    after: Confirmed,
) {
    // Reset also notifies paused players. The settings save does not wait on a probe.
    const refresh = (source: "playback" | "tidal" | "youtube") =>
        void client.resetQueries({
            queryKey: queryKeys.playbackQuality(after.userId, source),
        });
    const playbackChanged = before.playbackQuality !== after.playbackQuality;
    if (playbackChanged) refresh("playback");
    // Playback quality selects the TIDAL tier while an admin shares the account.
    const shared = client.getQueryData<RemoteProviderStatus | null>(
        queryKeys.tidalStreamingStatus(after.userId),
    )?.sharedAccount;
    if (
        before.tidalStreamingQuality !== after.tidalStreamingQuality ||
        (playbackChanged && shared)
    )
        refresh("tidal");
    if (before.ytMusicQuality !== after.ytMusicQuality) refresh("youtube");
}

async function savePreferences(
    client: QueryClient,
    saved: Snapshot,
    draft: Draft,
) {
    const {
        current,
        values: { userId },
    } = saved;
    const confirmed: Confirmed = await api.updateSettings(draft);
    if (!current() || confirmed.userId !== userId)
        throw new Error("Unconfirmed listener settings");
    refreshQuality(client, saved.values, confirmed);
    await publishPreferences(client, userId, confirmed, current);
    return confirmed;
}

async function commitSettings(
    client: QueryClient,
    saved: Snapshot,
    draft: Draft,
) {
    const done = savePreferences(client, saved, draft);
    const pending = {
        userId: saved.values.userId,
        current: saved.current,
        done,
    };
    saving.set(client, pending);
    try {
        return await done;
    } finally {
        if (saving.get(client) === pending) saving.delete(client);
    }
}

/** Load the listener's preferences and retry a failed read without replacing edits. */
export function useSettingsData(userId: string) {
    const { saved, setSaved, ...source } = useSettingsRead(userId);
    const confirm = (current: Snapshot["current"], confirmed: Confirmed) => {
        setSaved((previous) =>
            previous?.current === current
                ? refreshPicture({ values: confirmed, current }, previous)
                : previous,
        );
    };
    return { ...source, saved, confirm };
}

type EditorSource = ReturnType<typeof useSettingsData> & { saved: Snapshot };

function useEdits() {
    const [draft, edit] = useState<Draft>({});
    const [pending, submit] = useState<Draft | null>(null);
    const status = useInlineStatus();
    function updateSettings(fields: Draft) {
        edit((previous) => ({ ...previous, ...fields }));
        if (!pending) status.reset();
    }
    function begin() {
        submit(draft);
        edit({});
        status.setLoading();
    }
    function restore() {
        edit((later) => ({ ...draft, ...later }));
        status.setError("Failed to save");
    }
    return {
        draft,
        pending,
        status,
        updateSettings,
        begin,
        restore,
        finish: () => submit(null),
    };
}

/** Keep draft edits and notices inside the lifetime of one loaded settings form. */
export function useSettingsEditor({ saved, retire, confirm }: EditorSource) {
    const client = useQueryClient();
    const edits = useEdits();
    const { current, values } = saved;
    const { draft, pending, status, updateSettings } = edits;
    const dirty = Object.keys(draft).length > 0;
    async function saveSettings() {
        if (!current()) return retire(current);
        if (!dirty || pending || activeSave(client, values.userId)) return;
        edits.begin();
        try {
            const confirmed = await commitSettings(client, saved, draft);
            if (!current()) return retire(current);
            confirm(current, confirmed);
            status.setSuccess("Saved");
        } catch {
            if (!current()) return retire(current);
            log.error("Could not save listener settings");
            edits.restore();
        } finally {
            edits.finish();
        }
    }
    return {
        settings: { ...values, ...pending, ...draft },
        updateSettings,
        saveSettings,
        dirty,
        isSaving: !!pending,
        saveStatus: dirty && status.status === "success" ? null : status.props,
    };
}
