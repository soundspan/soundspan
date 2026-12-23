"use client";

import { Check, Network } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";
import type { ListeningOption } from "@/lib/api/listeningPreferences";
import { cn } from "@/utils/cn";
import type { useListeningOptions } from "../hooks/useListeningOptions";
import {
    hasRoom,
    MAX_CHOICES_PER_KIND,
    type ChoiceKind,
    type TasteDraft,
} from "../tasteDraft";

const TITLES: Record<ChoiceKind, string> = {
    artists: "Artists",
    genres: "Genres",
};

interface TasteOptionSectionProps {
    kind: ChoiceKind;
    query: ReturnType<typeof useListeningOptions>;
    draft: TasteDraft;
    /** True while a write is pending. */
    disabled: boolean;
    onToggle: (kind: ChoiceKind, option: ListeningOption) => void;
}

function OptionButton({
    option,
    picked,
    disabled,
    onToggle,
}: {
    option: ListeningOption;
    picked: boolean;
    disabled: boolean;
    onToggle: () => void;
}) {
    return (
        <button
            type="button"
            aria-pressed={picked}
            disabled={disabled}
            onClick={onToggle}
            className={cn(
                "inline-flex min-h-10 max-w-full items-center gap-2 rounded-full border px-4 text-sm transition-colors focus:outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/50 disabled:cursor-not-allowed disabled:opacity-50",
                picked
                    ? "border-white bg-white font-semibold text-black"
                    : "border-white/10 bg-white/5 text-gray-300 hover:bg-white/10 hover:text-white",
            )}
        >
            {picked && (
                <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span className="truncate">{option.label}</span>
            {!option.local && (
                <span className="inline-flex shrink-0 items-center gap-1 text-xs opacity-80">
                    <Network className="h-3 w-3" aria-hidden="true" />
                    Peer
                </span>
            )}
        </button>
    );
}

function OptionList({
    kind,
    query,
    draft,
    disabled,
    onToggle,
}: TasteOptionSectionProps) {
    const picked = new Set(draft[kind].map((choice) => choice.value));
    const full = !hasRoom(draft, kind);
    if (query.isPending) return <GradientSpinner size="md" />;
    if (query.options.length === 0 && !query.isError) {
        return (
            <p className="text-sm text-white/60">
                No {kind} match your search.
            </p>
        );
    }
    return (
        <ul className="flex flex-wrap gap-2">
            {query.options.map((option) => (
                <li key={option.value} className="max-w-full">
                    <OptionButton
                        option={option}
                        picked={picked.has(option.value)}
                        disabled={
                            disabled || (full && !picked.has(option.value))
                        }
                        onToggle={() => onToggle(kind, option)}
                    />
                </li>
            ))}
        </ul>
    );
}

/** Toggle buttons for one kind of choice, with paging and a retry. */
export function TasteOptionSection(props: TasteOptionSectionProps) {
    const { kind, query, draft } = props;
    return (
        <section aria-label={TITLES[kind]} className="mb-8">
            <SectionHeader title={TITLES[kind]} size="sm" />
            {!hasRoom(draft, kind) && (
                <p className="mb-3 text-sm text-white/60">
                    You picked {MAX_CHOICES_PER_KIND} {kind}. Remove one to add
                    another.
                </p>
            )}
            <OptionList {...props} />
            {query.isError && (
                <div role="alert" className="mt-3 text-sm text-red-300">
                    <p className="mb-2">Could not load {kind}.</p>
                    <Button
                        className="min-h-10"
                        onClick={() =>
                            void (query.isFetchNextPageError
                                ? query.fetchNextPage()
                                : query.refetch())
                        }
                    >
                        Try again
                    </Button>
                </div>
            )}
            {query.hasNextPage && !query.isError && (
                <Button
                    className="mt-4 min-h-10"
                    aria-label={`Show more ${kind}`}
                    isLoading={query.isFetchingNextPage}
                    onClick={() => void query.fetchNextPage()}
                >
                    Show more
                </Button>
            )}
        </section>
    );
}
