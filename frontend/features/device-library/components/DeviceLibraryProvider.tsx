"use client";

import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import type { DeviceUser } from "@/lib/deviceLibrary/access";
import { setOfflineArtwork } from "@/lib/deviceLibrary/offlineArtwork";
import {
    deviceAccess,
    deviceLibrary,
    getUnsupportedReason,
    onDroppedPlays,
    openDeviceLibrary,
    playOutbox,
    sweepDeviceStorage,
} from "@/lib/deviceLibrary/runtime";
import { frontendLogger } from "@/lib/logger";
import { useDeviceArtworkUrls } from "../hooks/useDeviceArtworkUrls";
import { useDeviceLibrary } from "../hooks/useDeviceLibrary";
import {
    DeviceLibraryContext,
    type SignOutChoice,
    type SignOutQuestion,
} from "../deviceLibraryContext";
import { SignOutDialog } from "./SignOutDialog";

const HOUR_MS = 60 * 60 * 1000;
const log = frontendLogger.child("DeviceLibrary");

async function confirmAccount(user: DeviceUser): Promise<string> {
    const identity = api.getServerIdentity();
    return deviceAccess.confirm({ ...identity, userId: user.id }, user);
}

/** Continues work that needs the server. Safe to call at any time. */
async function catchUp(): Promise<void> {
    await deviceLibrary.resume();
    await Promise.all([playOutbox.flush(), deviceLibrary.reconcile()]);
}

/** Opens saved music after the server confirmed the account. */
function useConfirmedAccount(): void {
    const { isAuthenticated, user } = useAuth();
    const userRef = useRef(user);
    const userId = user?.id;

    useEffect(() => {
        userRef.current = user;
    }, [user]);

    useEffect(() => {
        const current = userRef.current;
        if (!isAuthenticated || !userId || !current) return;
        if (getUnsupportedReason()) return;
        const isCurrent = api.captureSession();
        let isActive = true;
        const run = async () => {
            const scope = await confirmAccount(current);
            if (!isActive || !isCurrent()) return;
            await openDeviceLibrary(scope);
            if (isActive) await catchUp();
        };
        void run().catch(() => {
            log.warn("Saved music could not be opened");
            if (isActive) deviceLibrary.markFailed();
        });

        // A tab that stays open for weeks must not run out of offline access.
        // Only an answer of the server renews it.
        const renew = async () => {
            const fresh = await api.getCurrentUser();
            if (isActive && isCurrent()) await confirmAccount(fresh);
        };
        const tryRenew = () =>
            void renew().catch((error: unknown) => {
                // Any failure but a rejection is tried again later.
                if (isActive && isCurrent()) api.endRejectedSession(error);
            });
        const onOnline = () => {
            tryRenew();
            void catchUp().catch(() =>
                log.warn("Saved music could not catch up with the server"),
            );
        };
        const renewal = setInterval(tryRenew, 12 * HOUR_MS);
        window.addEventListener("online", onOnline);
        return () => {
            isActive = false;
            clearInterval(renewal);
            window.removeEventListener("online", onOnline);
        };
    }, [isAuthenticated, userId]);
}

function useDroppedPlayNotice(): void {
    useEffect(
        () =>
            onDroppedPlays((count) => {
                toast.info(
                    count === 1
                        ? "1 offline play could not be added to your history"
                        : `${count} offline plays could not be added to your history`,
                );
            }),
        [],
    );
}

/** Runs once per launch, also on the sign-in page. */
function useAbandonedMusicCleanup(): void {
    useEffect(() => {
        if (getUnsupportedReason()) return;
        void sweepDeviceStorage().catch(() =>
            log.warn("Abandoned music could not be checked"),
        );
    }, []);
}

/**
 * Asks before a sign-out, unless a read proved that nothing is stored. An
 * empty list in memory proves nothing, because storage can still be opening.
 */
function useSignOutChoice() {
    const [question, setQuestion] = useState<SignOutQuestion | null>(null);
    const answer = useRef<((choice: SignOutChoice) => void) | null>(null);
    const confirmSignOut = useCallback(async (): Promise<SignOutChoice> => {
        const contents = await deviceAccess.readContents();
        if (contents === "empty") return "remove";
        setQuestion(contents);
        return new Promise((resolve) => {
            answer.current?.(null);
            answer.current = resolve;
        });
    }, []);
    const choose = useCallback((choice: SignOutChoice) => {
        setQuestion(null);
        answer.current?.(choice);
        answer.current = null;
    }, []);
    return { question, confirmSignOut, choose };
}

/** Runs the device library for the whole app and shares its artwork. */
export function DeviceLibraryProvider({ children }: { children: ReactNode }) {
    const { isOfflineLibrary } = useAuth();
    const { scope, files, artworkVersion } = useDeviceLibrary();
    const artwork = useDeviceArtworkUrls(scope, files.length, artworkVersion);
    const { question, confirmSignOut, choose } = useSignOutChoice();
    useConfirmedAccount();
    useDroppedPlayNotice();
    useAbandonedMusicCleanup();

    // The player reads covers from here only while the server is unreachable.
    useEffect(() => {
        if (!isOfflineLibrary) return;
        setOfflineArtwork(artwork);
        return () => setOfflineArtwork(new Map());
    }, [isOfflineLibrary, artwork]);

    const value = useMemo(
        () => ({ artwork, confirmSignOut }),
        [artwork, confirmSignOut],
    );
    return (
        <DeviceLibraryContext.Provider value={value}>
            {children}
            <SignOutDialog question={question} onChoose={choose} />
        </DeviceLibraryContext.Provider>
    );
}
