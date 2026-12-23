"use client";

import Link from "next/link";
import { toast } from "sonner";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/lib/auth-context";
import {
    useIsWritingPreferences,
    useListeningPreferences,
    useSkipListeningPreferences,
} from "../hooks/useListeningPreferences";

function PromptCard({ userId }: { userId: string }) {
    const { data } = useListeningPreferences(userId);
    const skip = useSkipListeningPreferences(userId);
    const isWriting = useIsWritingPreferences(userId);
    if (data?.status !== "PENDING") return null;
    return (
        <section
            aria-labelledby="taste-prompt-title"
            className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-white/10 bg-white/5 p-4"
        >
            <div className="min-w-0">
                <h2
                    id="taste-prompt-title"
                    className="text-lg font-semibold text-white"
                >
                    Pick a few artists or genres
                </h2>
                <p className="mt-1 text-sm text-white/60">
                    Get better recommendations before you build up a listening
                    history.
                </p>
            </div>
            <div className="flex flex-wrap gap-3">
                <Link
                    href="/listening-preferences"
                    className="inline-flex min-h-10 items-center rounded-full bg-brand px-5 text-sm font-semibold text-black transition-colors hover:bg-brand-hover"
                >
                    Choose
                </Link>
                <Button
                    variant="ghost"
                    className="min-h-10"
                    disabled={isWriting}
                    isLoading={skip.isPending}
                    onClick={() =>
                        skip.mutate(undefined, {
                            onError: () =>
                                toast.error("Could not skip. Try again."),
                        })
                    }
                >
                    Skip
                </Button>
            </div>
        </section>
    );
}

/** Home prompt for a listener who has neither chosen nor skipped. */
export function TastePromptCard() {
    const { user, isAuthenticated } = useAuth();
    return isAuthenticated && user ? (
        <PromptCard key={user.id} userId={user.id} />
    ) : null;
}
