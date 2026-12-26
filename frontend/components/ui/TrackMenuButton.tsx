import type React from "react";
import { cn } from "@/utils/cn";

/** One action in a song or episode menu. */
export function TrackMenuButton({
    onClick,
    disabled = false,
    icon,
    label,
    disabledTitle,
    className: customClassName,
}: {
    onClick: (e: React.MouseEvent) => void;
    disabled?: boolean;
    icon: React.ReactNode;
    label: string;
    disabledTitle?: string;
    className?: string;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className={cn(
                "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors",
                disabled
                    ? "cursor-not-allowed text-red-300/80"
                    : "text-gray-200 hover:bg-white/10 hover:text-white",
                customClassName,
            )}
            role="menuitem"
            title={disabled && disabledTitle ? disabledTitle : label}
        >
            {icon}
            {label}
        </button>
    );
}
