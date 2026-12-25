export interface SidebarNavigationItem {
    name: string;
    href: string;
    badge?: string;
    /** Visual accent for special destinations (vibe = brand AI glow). */
    accent?: "vibe";
}

export interface MobileQuickLinkItem {
    name: string;
    href: string;
}

export const SIDEBAR_NAVIGATION: SidebarNavigationItem[] = [
    { name: "Home", href: "/" },
    { name: "Explore", href: "/explore" },
    { name: "Release Radar", href: "/releases" },
    { name: "Library", href: "/library" },
    { name: "Vibe", href: "/vibe", accent: "vibe" },
    { name: "Listen Together", href: "/listen-together" },
    { name: "Audiobooks", href: "/audiobooks" },
    { name: "Podcasts", href: "/podcasts" },
];

export const MOBILE_QUICK_LINKS: MobileQuickLinkItem[] = [
    { name: "Home", href: "/" },
    { name: "Explore", href: "/explore" },
    { name: "Release Radar", href: "/releases" },
    { name: "Vibe", href: "/vibe" },
    { name: "Listen Together", href: "/listen-together" },
];

/**
 * Executes hasMyHistoryLink.
 */
export function hasMyHistoryLink(
    links: ReadonlyArray<{ href: string }>,
): boolean {
    return links.some((link) => link.href === "/my-history");
}
