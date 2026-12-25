import Link from "next/link";
import { ChevronRight } from "lucide-react";

interface ShowAllLinkProps {
    href: string;
    label?: string;
}

/** Link to a full result list. It is a TV section, so a remote can reach it. */
export function ShowAllLink({ href, label = "Show all" }: ShowAllLinkProps) {
    return (
        <div
            data-tv-section={`search-${label.toLowerCase().replace(/ /g, "-")}`}
        >
            <Link
                href={href}
                data-tv-card
                data-tv-card-index={0}
                className="group inline-flex items-center gap-1 px-3 py-2 text-sm font-semibold text-gray-400 transition-colors hover:text-white"
            >
                {label}
                <ChevronRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
            </Link>
        </div>
    );
}
