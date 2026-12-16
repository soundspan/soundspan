import type { Ref } from "react";
import { cn } from "@/utils/cn";
import type { OverlayTab } from "../hooks/useOverlayDrawer";

const panels = [
    ["queue", "Up Next"],
    ["lyrics", "Lyrics"],
    ["related", "Related"],
] as const;

interface TabButtons {
    active: OverlayTab;
    select: (tab: OverlayTab) => void;
    opener?: Ref<HTMLButtonElement>;
    desktop?: boolean;
}

/** Use the same native controls in the collapsed, expanded and desktop panel rows. */
export function OverlayTabButtons({
    active,
    select,
    opener,
    desktop,
}: TabButtons) {
    return panels.map(([id, label]) => (
        <button
            key={id}
            type="button"
            ref={active === id ? opener : undefined}
            onClick={() => select(id)}
            aria-pressed={opener ? undefined : active === id}
            className={cn(
                "border-b pb-0.5 transition-colors focus-visible:outline-2 focus-visible:outline-white",
                !desktop && "font-medium",
                active === id
                    ? "border-brand-hover text-brand-hover"
                    : "border-transparent text-gray-400 hover:text-white",
            )}
        >
            {label}
        </button>
    ));
}
