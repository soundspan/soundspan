"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { hasApiErrorStatus } from "@/lib/api/core";
import type { ListeningPreferences } from "@/lib/api/listeningPreferences";
import {
    useIsWritingPreferences,
    useResetListeningPreferences,
    useSaveListeningPreferences,
    useSkipListeningPreferences,
} from "../hooks/useListeningPreferences";
import { isEmptyDraft, type TasteDraft } from "../tasteDraft";

interface TasteActionsProps {
    userId: string;
    saved: ListeningPreferences;
    draft: TasteDraft;
}

interface ResetButtonProps {
    reset: ReturnType<typeof useResetListeningPreferences>;
    disabled: boolean;
    onDone: () => void;
}

interface SkipButtonProps {
    skip: ReturnType<typeof useSkipListeningPreferences>;
    disabled: boolean;
    onDone: () => void;
}

function saveErrorMessage(error: unknown): string {
    return hasApiErrorStatus(error, 409)
        ? "Some choices are no longer in your library. Remove the marked ones and save again."
        : "Could not save. Your choices are still here.";
}

function ResetButton({ reset, disabled, onDone }: ResetButtonProps) {
    const [isConfirming, setIsConfirming] = useState(false);
    const clear = () =>
        reset.mutate(undefined, {
            onSuccess: () => {
                onDone();
                toast.success("Preferences cleared");
            },
            onError: () => toast.error("Could not clear your preferences"),
        });
    return (
        <>
            <Button
                variant="danger"
                className="min-h-10"
                disabled={disabled}
                isLoading={reset.isPending}
                onClick={() => setIsConfirming(true)}
            >
                Reset
            </Button>
            <ConfirmDialog
                isOpen={isConfirming}
                onClose={() => setIsConfirming(false)}
                onConfirm={clear}
                title="Reset listening preferences?"
                message="This clears your saved artists and genres. Your history, likes and playlists stay as they are."
                confirmText="Reset"
            />
        </>
    );
}

function SkipButton({ skip, disabled, onDone }: SkipButtonProps) {
    const router = useRouter();
    // A mutate callback does not run after the listener leaves this page, so a
    // late reply cannot navigate away from somewhere else.
    const leave = () =>
        skip.mutate(undefined, {
            onSuccess: () => {
                onDone();
                router.push("/");
            },
            onError: () => toast.error("Could not skip. Try again."),
        });
    return (
        <Button
            variant="ghost"
            className="min-h-10"
            disabled={disabled}
            isLoading={skip.isPending}
            onClick={leave}
        >
            Skip for now
        </Button>
    );
}

/** Save, skip and reset controls with a retry after a failed save. */
export function TasteActions({ userId, saved, draft }: TasteActionsProps) {
    const save = useSaveListeningPreferences(userId);
    const skip = useSkipListeningPreferences(userId);
    const reset = useResetListeningPreferences(userId);
    const isWriting = useIsWritingPreferences(userId);
    const isEmpty = isEmptyDraft(draft);
    const hasSaved = saved.artists.length + saved.genres.length > 0;
    return (
        <div className="border-t border-white/10 pt-6">
            {save.isError && (
                <p role="alert" className="mb-3 text-sm text-red-300">
                    {saveErrorMessage(save.error)}
                </p>
            )}
            {isEmpty && (
                <p className="mb-3 text-sm text-white/60">
                    {hasSaved
                        ? "Pick at least one to save, or use Reset to clear your saved choices."
                        : "Pick at least one artist or genre to save."}
                </p>
            )}
            <div className="flex flex-wrap gap-3">
                <Button
                    variant="primary"
                    className="min-h-10"
                    disabled={isEmpty || isWriting}
                    isLoading={save.isPending}
                    onClick={() =>
                        save.mutate(draft, {
                            onSuccess: () => toast.success("Preferences saved"),
                        })
                    }
                >
                    {save.isError ? "Try saving again" : "Save"}
                </Button>
                {saved.status === "PENDING" && (
                    <SkipButton
                        skip={skip}
                        disabled={isWriting}
                        onDone={save.reset}
                    />
                )}
                {hasSaved && (
                    <ResetButton
                        reset={reset}
                        disabled={isWriting}
                        onDone={save.reset}
                    />
                )}
            </div>
        </div>
    );
}
