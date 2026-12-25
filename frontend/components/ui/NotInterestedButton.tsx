import { X } from "lucide-react";

/**
 * Corner button that hides a suggestion. Its parent needs `group relative`.
 * Without a mouse it is always visible.
 */
export function NotInterestedButton({
    name,
    onClick,
}: {
    name: string;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            aria-label={`Not interested in ${name}`}
            title="Not interested"
            className="absolute top-2 right-2 w-8 h-8 rounded-full bg-black/70 text-gray-200 hover:text-white hover:bg-black flex items-center justify-center transition-opacity [@media(hover:hover)]:opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
        >
            <X className="w-4 h-4" />
        </button>
    );
}
