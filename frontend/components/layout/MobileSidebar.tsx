"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
    Calendar,
    Compass,
    Download,
    Heart,
    Home,
    Inbox,
    LogOut,
    MonitorDown,
    Radio,
    RefreshCw,
    Settings,
    Shield,
    Users,
    Waves,
    X,
} from "lucide-react";
import { cn } from "@/utils/cn";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useToast } from "@/lib/toast-context";
import { EqBars } from "@/components/ui/EqBars";
import Image from "next/image";
import { MOBILE_QUICK_LINKS } from "./socialNavigation";
import { showSignOutResult } from "@/features/device-library/deviceActions";
import { useConfirmSignOut } from "@/features/device-library/deviceLibraryContext";
import { DEVICE_LIBRARY_PATH } from "@/lib/deviceLibrary/accountKey";
import { NavCountBadge } from "./NavCountBadge";
import { useRequestsNavEntry } from "@/hooks/useMusicRequests";
import { BRAND_NAME } from "@/lib/brand";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";

interface MobileSidebarProps {
    isOpen: boolean;
    onClose: () => void;
    hasActiveSessions: boolean;
}

/**
 * Renders the MobileSidebar component.
 */
export function MobileSidebar({
    isOpen,
    onClose,
    hasActiveSessions,
}: MobileSidebarProps) {
    const pathname = usePathname();
    const { user, logout } = useAuth();
    const confirmSignOut = useConfirmSignOut();
    const { toast } = useToast();
    const requestsNav = useRequestsNavEntry();
    const [isSyncing, setIsSyncing] = useState(false);

    // Close on route change
    useEffect(() => {
        onClose();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pathname]);

    // Handle library sync
    const handleSync = async () => {
        if (isSyncing) return;

        try {
            setIsSyncing(true);
            await api.scanLibrary();
            window.dispatchEvent(new CustomEvent("notifications-changed"));
            onClose();
        } catch (error) {
            sharedFrontendLogger.error("Failed to sync library:", error);
            toast.error("Failed to start scan. Please try again.");
        } finally {
            setTimeout(() => setIsSyncing(false), 2000);
        }
    };

    // Handle logout
    const handleLogout = async () => {
        try {
            const choice = await confirmSignOut();
            if (!choice) return;
            showSignOutResult(
                await logout({ removeDeviceFiles: choice === "remove" }),
            );
            onClose();
        } catch (error) {
            sharedFrontendLogger.error("Logout error:", error);
            toast.error("Failed to logout");
        }
    };

    if (!isOpen) return null;

    const quickLinkIcons: Record<string, typeof Compass> = {
        "/": Home,
        "/explore": Compass,
        "/releases": Calendar,
        "/discover": Compass,
        "/import": Download,
        "/playlist/my-liked": Heart,
        "/radio": Radio,
        "/vibe": Waves,
        "/listen-together": Users,
    };

    return (
        <>
            {/* Backdrop */}
            <div
                className="fixed inset-0 bg-black/60  z-50 transition-opacity"
                onClick={onClose}
                aria-hidden="true"
            />

            {/* Sidebar Drawer */}
            <div
                className="fixed inset-y-0 left-0 w-[280px] bg-surface z-50 flex flex-col overflow-hidden transform transition-transform border-r border-white/[0.06] z-100"
                style={{
                    paddingTop:
                        "max(env(safe-area-inset-top, 0px), var(--titlebar-height))",
                }}
            >
                {/* Header */}
                <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.06]">
                    <Link
                        href="/"
                        className="flex-1 min-w-0 flex items-center gap-3"
                        onClick={onClose}
                    >
                        <Image
                            src="/assets/images/soundspan.webp"
                            alt={BRAND_NAME}
                            width={32}
                            height={32}
                            sizes="32px"
                            className="flex-shrink-0"
                        />
                        <span className="brand-wordmark text-2xl font-bold text-white tracking-tight truncate">
                            {BRAND_NAME}
                        </span>
                    </Link>
                    <button
                        onClick={onClose}
                        className="w-9 h-9 flex items-center justify-center text-gray-400 hover:text-white transition-colors rounded-full hover:bg-white/10"
                        aria-label="Close menu"
                    >
                        <X className="w-5 h-5" />
                    </button>
                </div>

                {/* Menu Content */}
                <nav
                    className="flex-1 overflow-y-auto py-4"
                    role="navigation"
                    aria-label="Mobile menu"
                >
                    {/* Quick Links Section */}
                    <div className="px-3 mb-6">
                        <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest px-3 mb-2">
                            Quick Links
                        </div>
                        {MOBILE_QUICK_LINKS.map((link) => {
                            const Icon = quickLinkIcons[link.href] ?? Compass;
                            return (
                                <Link
                                    key={link.href}
                                    href={link.href}
                                    aria-current={
                                        pathname === link.href
                                            ? "page"
                                            : undefined
                                    }
                                    aria-label={link.name}
                                    className={cn(
                                        "flex items-center gap-3 px-3 py-3 rounded-lg transition-colors",
                                        pathname === link.href
                                            ? "bg-white/10 text-white"
                                            : "text-gray-400 hover:text-white hover:bg-white/5",
                                    )}
                                >
                                    <Icon className="w-5 h-5" />
                                    <span className="text-[15px] font-medium">
                                        {link.name}
                                    </span>
                                    {link.href === "/listen-together" &&
                                        hasActiveSessions && <EqBars />}
                                </Link>
                            );
                        })}
                    </div>

                    {/* Actions Section */}
                    <div className="px-3">
                        <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-widest px-3 mb-2">
                            Actions
                        </div>

                        <button
                            onClick={handleSync}
                            disabled={isSyncing}
                            className={cn(
                                "w-full flex items-center gap-3 px-3 py-3 rounded-lg transition-colors text-left",
                                isSyncing
                                    ? "text-green-400"
                                    : "text-gray-400 hover:text-white hover:bg-white/5",
                            )}
                        >
                            <RefreshCw
                                className={cn(
                                    "w-5 h-5",
                                    isSyncing && "animate-spin",
                                )}
                            />
                            <span className="text-[15px] font-medium">
                                {isSyncing ? "Syncing..." : "Sync Library"}
                            </span>
                        </button>

                        <Link
                            href={DEVICE_LIBRARY_PATH}
                            aria-current={
                                pathname === DEVICE_LIBRARY_PATH
                                    ? "page"
                                    : undefined
                            }
                            className={cn(
                                "flex items-center gap-3 px-3 py-3 rounded-lg transition-colors",
                                pathname === DEVICE_LIBRARY_PATH
                                    ? "bg-white/10 text-white"
                                    : "text-gray-400 hover:text-white hover:bg-white/5",
                            )}
                        >
                            <MonitorDown className="w-5 h-5" />
                            <span className="text-[15px] font-medium">
                                On this device
                            </span>
                        </Link>

                        <Link
                            href="/settings"
                            aria-current={
                                pathname === "/settings" ? "page" : undefined
                            }
                            className={cn(
                                "flex items-center gap-3 px-3 py-3 rounded-lg transition-colors",
                                pathname === "/settings"
                                    ? "bg-white/10 text-white"
                                    : "text-gray-400 hover:text-white hover:bg-white/5",
                            )}
                        >
                            <Settings className="w-5 h-5" />
                            <span className="text-[15px] font-medium">
                                Settings
                            </span>
                        </Link>

                        {requestsNav && (
                            <Link
                                href="/requests"
                                aria-current={
                                    pathname === "/requests"
                                        ? "page"
                                        : undefined
                                }
                                className={cn(
                                    "flex items-center gap-3 px-3 py-3 rounded-lg transition-colors",
                                    pathname === "/requests"
                                        ? "bg-white/10 text-white"
                                        : "text-gray-400 hover:text-white hover:bg-white/5",
                                )}
                            >
                                <Inbox className="w-5 h-5" />
                                <span className="text-[15px] font-medium">
                                    {requestsNav.label}
                                </span>
                                {requestsNav.badge && (
                                    <NavCountBadge
                                        value={requestsNav.badge}
                                        label={requestsNav.badgeLabel}
                                        className="ml-auto"
                                    />
                                )}
                            </Link>
                        )}

                        {user?.role === "admin" && (
                            <Link
                                href="/admin"
                                aria-current={
                                    pathname === "/admin" ? "page" : undefined
                                }
                                className={cn(
                                    "flex items-center gap-3 px-3 py-3 rounded-lg transition-colors",
                                    pathname === "/admin"
                                        ? "bg-white/10 text-white"
                                        : "text-gray-400 hover:text-white hover:bg-white/5",
                                )}
                            >
                                <Shield className="w-5 h-5" />
                                <span className="text-[15px] font-medium">
                                    Admin
                                </span>
                            </Link>
                        )}
                    </div>
                </nav>

                {/* Footer - Logout */}
                <div className="border-t border-white/[0.06] p-3">
                    <button
                        onClick={handleLogout}
                        className="w-full flex items-center gap-3 px-3 py-3 rounded-lg text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors"
                    >
                        <LogOut className="w-5 h-5" />
                        <span className="text-[15px] font-medium">Logout</span>
                    </button>
                </div>
            </div>
        </>
    );
}
