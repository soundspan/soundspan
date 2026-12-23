"use client";

import { useState } from "react";
import { Music, SlidersHorizontal } from "lucide-react";
import { PageHeader } from "@/components/layout/PageHeader";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import type { ListeningPreferences } from "@/lib/api/listeningPreferences";
import {
    useListeningOptions,
    useSettledSearch,
} from "../hooks/useListeningOptions";
import {
    useIsWritingPreferences,
    useListeningPreferences,
    useTasteDraft,
} from "../hooks/useListeningPreferences";
import { removeChoice, toggleOption, type TasteDraft } from "../tasteDraft";
import { TasteActions } from "./TasteActions";
import { TasteChoiceChips } from "./TasteChoiceChips";
import { TasteOptionSection } from "./TasteOptionSection";
import { TastePreview } from "./TastePreview";

interface PickersProps {
    draft: TasteDraft;
    disabled: boolean;
    onUpdate: (update: (current: TasteDraft) => TasteDraft) => void;
}

function EmptyLibrary({ onCheck }: { onCheck: () => void }) {
    return (
        <EmptyState
            icon={<Music className="h-12 w-12" aria-hidden="true" />}
            title="There is no music to choose from yet"
            description="If your library is still being scanned, come back when the scan finishes. You can open this page from Settings at any time."
            action={{ label: "Check again", onClick: onCheck }}
        />
    );
}

function TastePickers({ draft, disabled, onUpdate }: PickersProps) {
    const [search, setSearch] = useState("");
    const q = useSettledSearch(search);
    const artists = useListeningOptions("artists", q);
    const genres = useListeningOptions("genres", q);
    const isEmptyLibrary =
        q === "" &&
        search === "" &&
        [artists, genres].every(
            (query) => query.isSuccess && query.options.length === 0,
        );
    if (isEmptyLibrary) {
        return (
            <EmptyLibrary
                onCheck={() => {
                    void artists.refetch();
                    void genres.refetch();
                }}
            />
        );
    }
    return (
        <>
            <label className="mb-6 block text-sm text-white">
                Search artists and genres
                <input
                    type="search"
                    value={search}
                    maxLength={100}
                    onChange={(event) => setSearch(event.target.value)}
                    className="mt-2 min-h-10 w-full rounded-full border border-white/10 bg-surface-hover px-4 text-sm text-white placeholder:text-gray-400 focus:border-brand focus:outline-none"
                />
            </label>
            {(
                [
                    ["artists", artists],
                    ["genres", genres],
                ] as const
            ).map(([kind, query]) => (
                <TasteOptionSection
                    key={kind}
                    kind={kind}
                    query={query}
                    draft={draft}
                    disabled={disabled}
                    onToggle={(target, option) =>
                        onUpdate((current) =>
                            toggleOption(current, target, option),
                        )
                    }
                />
            ))}
        </>
    );
}

function TasteEditor({
    userId,
    saved,
}: {
    userId: string;
    saved: ListeningPreferences;
}) {
    const { draft, updateDraft } = useTasteDraft(userId, saved);
    // Save and Reset replace the draft, so an edit made meanwhile would be lost.
    const isWriting = useIsWritingPreferences(userId);
    return (
        <>
            <TasteChoiceChips
                draft={draft}
                disabled={isWriting}
                onRemove={(kind, key) =>
                    updateDraft((current) => removeChoice(current, kind, key))
                }
            />
            <TastePickers
                draft={draft}
                disabled={isWriting}
                onUpdate={updateDraft}
            />
            <TastePreview draft={draft} />
            <TasteActions userId={userId} saved={saved} draft={draft} />
        </>
    );
}

/** Editor for the signed-in listener's artist and genre choices. */
export function ListeningPreferencesView({ userId }: { userId: string }) {
    const preferences = useListeningPreferences(userId);
    return (
        <div className="mx-auto max-w-4xl p-4 md:p-8">
            <PageHeader
                title="Listening preferences"
                subtitle="Pick artists or genres you like. They shape your first recommendations until your own listening takes over. Only you can see them."
                icon={SlidersHorizontal}
            />
            {preferences.isPending && <GradientSpinner size="md" />}
            {preferences.isError && !preferences.data && (
                <div role="alert" className="text-sm text-red-300">
                    <p className="mb-3">Could not load your preferences.</p>
                    <Button
                        className="min-h-10"
                        onClick={() => void preferences.refetch()}
                    >
                        Try again
                    </Button>
                </div>
            )}
            {preferences.data && (
                <TasteEditor userId={userId} saved={preferences.data} />
            )}
        </div>
    );
}
