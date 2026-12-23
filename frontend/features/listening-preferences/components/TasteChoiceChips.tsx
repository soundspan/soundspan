"use client";

import { useRef } from "react";
import { X } from "lucide-react";
import {
    choiceKey,
    draftSummary,
    type ChoiceKind,
    type DraftChoice,
    type TasteDraft,
} from "../tasteDraft";

interface TasteChoiceChipsProps {
    draft: TasteDraft;
    /** True while a write is pending. */
    disabled: boolean;
    onRemove: (kind: ChoiceKind, key: string) => void;
}

function Chip({
    choice,
    disabled,
    onRemove,
}: {
    choice: DraftChoice;
    disabled: boolean;
    onRemove: () => void;
}) {
    return (
        <li className="max-w-full">
            <button
                type="button"
                disabled={disabled}
                onClick={onRemove}
                aria-label={`Remove ${choice.label}${choice.available ? "" : ", not in your library"}`}
                className="inline-flex min-h-10 max-w-full items-center gap-2 rounded-full border border-white/10 bg-white/10 px-4 text-sm text-white transition-colors hover:bg-white/20 focus:outline-none focus-visible:border-brand disabled:cursor-not-allowed disabled:opacity-50"
            >
                <span className="truncate">{choice.label}</span>
                {!choice.available && (
                    <span className="shrink-0 text-xs text-yellow-300">
                        Not in library
                    </span>
                )}
                <X className="h-4 w-4 shrink-0" aria-hidden="true" />
            </button>
        </li>
    );
}

/** Every current pick, always visible, with a spoken count. */
export function TasteChoiceChips({
    draft,
    disabled,
    onRemove,
}: TasteChoiceChipsProps) {
    const regionRef = useRef<HTMLElement>(null);
    const chips = (["artists", "genres"] as const).flatMap((kind) =>
        draft[kind].map((choice) => ({ kind, choice })),
    );
    const remove = (kind: ChoiceKind, key: string) => {
        // The pressed chip disappears, so keep keyboard focus in this region.
        regionRef.current?.focus();
        onRemove(kind, key);
    };
    return (
        <section
            ref={regionRef}
            tabIndex={-1}
            aria-label="Your choices"
            className="mb-6 focus:outline-none"
        >
            <p
                role="status"
                aria-live="polite"
                className="text-sm text-white/60"
            >
                {draftSummary(draft)}
            </p>
            {chips.length > 0 && (
                <ul className="mt-3 flex flex-wrap gap-2">
                    {chips.map(({ kind, choice }) => (
                        <Chip
                            key={`${kind}:${choiceKey(choice)}`}
                            choice={choice}
                            disabled={disabled}
                            onRemove={() => remove(kind, choiceKey(choice))}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}
