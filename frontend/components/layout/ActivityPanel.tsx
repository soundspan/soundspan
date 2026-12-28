"use client";

import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import {
    useNotifications,
    type DownloadHistoryItem,
} from "@/hooks/useNotifications";
import { NotificationsTab } from "@/components/activity/NotificationsTab";
import { ActiveDownloadsTab } from "@/components/activity/ActiveDownloadsTab";
import { HistoryTab } from "@/components/activity/HistoryTab";
import { SocialTab } from "@/components/activity/SocialTab";
import { ImportsTab } from "@/components/activity/ImportsTab";
import { useSocialPresence } from "@/hooks/useSocialPresence";
import { useActiveYouTubeDownloads } from "@/hooks/useActiveYouTubeDownloads";
import { youtubeJobToDownloadItem } from "@/lib/youtube-bulk-download";
import { useAuth } from "@/lib/auth-context";
import { useDownloadContext } from "@/lib/download-context";
import {
    getActivityPanelBadgeState,
    getActivityTabBadge,
    getVisibleActivityTabIds,
    resolveActivityTab,
    type ActivityTab,
} from "@/components/layout/activityPanelTabs";
import {
    Bell,
    Download,
    FileInput,
    History,
    Users,
    ChevronLeft,
    ChevronRight,
    X,
} from "lucide-react";
import { cn } from "@/utils/cn";
import { useIsMobile, useIsTablet } from "@/hooks/useMediaQuery";

const TABS: { id: ActivityTab; label: string; icon: React.ElementType }[] = [
    { id: "notifications", label: "Notifications", icon: Bell },
    { id: "active", label: "Active", icon: Download },
    { id: "history", label: "History", icon: History },
    { id: "imports", label: "Imports", icon: FileInput },
    { id: "social", label: "Social", icon: Users },
];
const DESKTOP_PANEL_WIDTH = 380;
const DESKTOP_COLLAPSED_STRIP_WIDTH = 48;
const DESKTOP_COLLAPSED_OFFSET =
    DESKTOP_PANEL_WIDTH - DESKTOP_COLLAPSED_STRIP_WIDTH;

interface ActivityPanelProps {
    isOpen: boolean;
    onToggle: () => void;
    activeTab?: ActivityTab;
    onTabChange?: (tab: ActivityTab) => void;
}

function usePanelTabs(props: ActivityPanelProps, isAdmin: boolean) {
    const [internalTab, setInternalTab] =
        useState<ActivityTab>("notifications");
    const ids = getVisibleActivityTabIds(isAdmin);
    return {
        tabs: TABS.filter((tab) => ids.includes(tab.id)),
        active: resolveActivityTab(props.activeTab ?? internalTab, ids),
        select: props.onTabChange ?? setInternalTab,
    };
}

function usePanelDownloads(options: { enabled: boolean }) {
    const { downloadStatus, downloadBatch } = useDownloadContext();
    const { observe } = downloadBatch;
    const { jobs, activeCount, isError, refetch } =
        useActiveYouTubeDownloads(options);
    const active = downloadStatus.activeDownloads;
    const library = useMemo<DownloadHistoryItem[]>(
        () =>
            active.map((download) => ({
                ...download,
                updatedAt: download.completedAt ?? download.createdAt,
            })),
        [active],
    );
    const downloads = useMemo(() => {
        const nowIso = new Date().toISOString();
        return [
            ...library,
            ...jobs.map((job) => youtubeJobToDownloadItem(job, nowIso)),
        ];
    }, [library, jobs]);
    // The request can settle while a different tab or a closed overlay is visible.
    useLayoutEffect(() => observe(downloads), [observe, downloads]);
    const refresh = useCallback(async () => {
        window.dispatchEvent(new CustomEvent("download-status-changed"));
        await refetch();
    }, [refetch]);
    return {
        downloads,
        count: active.length + activeCount,
        refreshFailed: downloadStatus.refreshFailed || isError,
        refresh,
    };
}

function usePanelData(isOpen: boolean, isAdmin: boolean) {
    const options = useMemo(() => ({ enabled: isOpen }), [isOpen]);
    const notifications = useNotifications(options);
    const social = useSocialPresence(options);
    const transfers = usePanelDownloads(options);
    const badges = getActivityPanelBadgeState({
        unreadCount: notifications.unreadCount,
        activeDownloadCount: transfers.count,
        socialUserCount: social.users.length,
        isAdmin,
    });
    return { notifications, social, transfers, badges };
}

type PanelData = ReturnType<typeof usePanelData>;
type ContentProps = {
    active: ActivityTab;
    data: PanelData;
    isOpen: boolean;
    userId: string | undefined;
};

function NotificationContent({
    notifications,
}: Pick<PanelData, "notifications">) {
    return (
        <NotificationsTab
            notifications={notifications.notifications}
            loading={notifications.isLoading}
            error={notifications.error}
            markAsRead={notifications.markAsRead}
            clearNotification={notifications.clearNotification}
            clearAll={notifications.clearAll}
            queryEnabled={false}
        />
    );
}

function PanelContent({ active, data, isOpen, userId }: ContentProps) {
    const { transfers, social, notifications } = data;
    switch (active) {
        case "notifications":
            return <NotificationContent notifications={notifications} />;
        case "active":
            return (
                <ActiveDownloadsTab
                    downloads={transfers.downloads}
                    refreshFailed={transfers.refreshFailed}
                    refetch={transfers.refresh}
                    loading={false}
                    queryEnabled={false}
                />
            );
        case "history":
            return <HistoryTab />;
        case "imports":
            return isOpen ? <ImportsTab key={userId} /> : null;
        case "social":
            return (
                <SocialTab
                    users={social.users}
                    isLoading={social.isLoading}
                    error={social.error}
                    queryEnabled={false}
                />
            );
    }
}

type TabsProps = ReturnType<typeof usePanelTabs> & {
    badges: PanelData["badges"];
    overlay: boolean;
};

function TabBadge({
    badge,
    downloads,
    overlay,
}: {
    badge: number | null;
    downloads: boolean;
    overlay: boolean;
}) {
    if (!badge) return null;
    return (
        <span
            className={cn(
                "rounded-full font-bold flex items-center justify-center",
                overlay
                    ? "min-w-[18px] h-[18px] text-xs ml-1 px-1"
                    : "absolute top-1.5 right-1 min-w-[16px] h-[16px] px-0.5 text-[10px]",
                downloads
                    ? "bg-blue-500 text-white"
                    : overlay
                      ? "bg-brand-hover text-black"
                      : "bg-brand text-black",
            )}
        >
            {badge > 99 ? "99+" : badge}
        </span>
    );
}

function tabButtonStyle(overlay: boolean, selected: boolean) {
    if (overlay)
        return cn(
            "flex-1 flex items-center justify-center gap-2 py-3 text-sm font-medium transition-colors relative",
            selected
                ? "text-white border-b-2 border-brand-hover"
                : "text-white/50 hover:text-white/70",
        );
    return cn(
        "group flex items-center justify-center gap-2 py-3 px-3 transition-all duration-200 relative",
        selected
            ? "text-white border-b-2 border-brand flex-[2]"
            : "text-white/50 hover:text-white/70 hover:flex-[2] flex-1",
    );
}

function tabLabelStyle(overlay: boolean, selected: boolean) {
    if (overlay) return selected ? undefined : "sr-only sm:not-sr-only";
    return cn(
        "text-sm font-medium whitespace-nowrap overflow-hidden transition-all duration-200",
        selected
            ? "max-w-[100px] opacity-100"
            : "max-w-0 opacity-0 group-hover:max-w-[100px] group-hover:opacity-100",
    );
}

function PanelTabs({ tabs, active, select, badges, overlay }: TabsProps) {
    return (
        <div
            className={cn(
                "flex border-b border-white/10",
                !overlay && "px-2 gap-1",
            )}
        >
            {tabs.map(({ id, label, icon: Icon }) => {
                const selected = id === active;
                return (
                    <button
                        type="button"
                        key={id}
                        onClick={() => select(id)}
                        aria-pressed={selected}
                        title={label}
                        className={tabButtonStyle(overlay, selected)}
                    >
                        <Icon
                            aria-hidden
                            className={overlay ? "w-4 h-4" : "w-5 h-5 shrink-0"}
                        />
                        <span className={tabLabelStyle(overlay, selected)}>
                            {label}
                        </span>
                        <TabBadge
                            badge={getActivityTabBadge(id, badges)}
                            downloads={id === "active"}
                            overlay={overlay}
                        />
                    </button>
                );
            })}
        </div>
    );
}

type FrameProps = Pick<ActivityPanelProps, "onToggle" | "isOpen"> & {
    children: React.ReactNode;
};

function PanelHeader({
    overlay,
    onToggle,
}: Pick<FrameProps, "onToggle"> & { overlay: boolean }) {
    const Close = overlay ? X : ChevronRight;
    return (
        <div
            className={cn(
                "flex items-center justify-between py-4 border-b border-white/10",
                overlay ? "px-4" : "px-5",
            )}
        >
            <h2
                className={cn(
                    "font-semibold text-white",
                    overlay ? "text-lg" : "text-base whitespace-nowrap",
                )}
            >
                Activity
            </h2>
            <button
                type="button"
                onClick={onToggle}
                className={cn(
                    "hover:bg-white/10 transition-colors",
                    overlay ? "p-2 rounded-full" : "p-1.5 rounded",
                )}
                title={overlay ? "Close" : "Close panel"}
            >
                <Close className="w-5 h-5 text-white/60" />
            </button>
        </div>
    );
}

function OverlayFrame({ onToggle, isOpen, children }: FrameProps) {
    if (!isOpen) return null;
    return (
        <>
            <button
                type="button"
                aria-label="Close activity panel"
                tabIndex={-1}
                className="fixed inset-0 bg-black/60 z-[100]"
                onClick={onToggle}
            />
            <div
                className="fixed inset-y-0 right-0 w-full max-w-md bg-surface z-[101] flex flex-col"
                style={{
                    paddingTop:
                        "max(env(safe-area-inset-top, 0px), var(--titlebar-height))",
                }}
            >
                <PanelHeader overlay onToggle={onToggle} />
                {children}
            </div>
        </>
    );
}

type DesktopProps = FrameProps & { hasActivity: boolean };

function CollapsedStrip({
    isOpen,
    onToggle,
    hasActivity,
}: Omit<DesktopProps, "children">) {
    return (
        <button
            type="button"
            disabled={isOpen}
            aria-hidden={isOpen}
            onClick={onToggle}
            className={cn(
                "absolute left-0 top-0 bottom-0 w-12 flex items-center justify-center cursor-pointer hover:bg-surface-overlay transition-colors z-10",
                isOpen && "pointer-events-none opacity-0",
            )}
            title="Open activity panel"
        >
            <ChevronLeft className="w-5 h-5 text-white/40" />
            {hasActivity && (
                <span className="absolute top-4 right-3 w-2.5 h-2.5 rounded-full bg-brand" />
            )}
        </button>
    );
}

function DesktopFrame({
    onToggle,
    isOpen,
    children,
    hasActivity,
}: DesktopProps) {
    return (
        <div
            className="shrink-0 h-full relative z-10"
            style={{
                width: isOpen
                    ? DESKTOP_PANEL_WIDTH
                    : DESKTOP_COLLAPSED_STRIP_WIDTH,
            }}
        >
            <div
                className="absolute inset-y-0 right-0 bg-[#0d0d0d] rounded-tl-lg rounded-bl-lg border-l border-white/5 flex flex-col overflow-hidden transition-transform duration-200 ease-out"
                style={{
                    width: DESKTOP_PANEL_WIDTH,
                    transform: isOpen
                        ? "translateX(0)"
                        : `translateX(${DESKTOP_COLLAPSED_OFFSET}px)`,
                    willChange: "transform",
                }}
            >
                <CollapsedStrip
                    isOpen={isOpen}
                    onToggle={onToggle}
                    hasActivity={hasActivity}
                />
                <div
                    inert={!isOpen}
                    className={cn(
                        "flex flex-col h-full transition-opacity duration-150",
                        isOpen
                            ? "opacity-100"
                            : "opacity-0 pointer-events-none",
                    )}
                >
                    <PanelHeader overlay={false} onToggle={onToggle} />
                    {children}
                </div>
            </div>
        </div>
    );
}

/** Show the permitted Activity tabs in a desktop panel or mobile overlay. */
export function ActivityPanel(props: ActivityPanelProps) {
    const { user } = useAuth();
    const isAdmin = user?.role === "admin";
    const navigation = usePanelTabs(props, isAdmin);
    const data = usePanelData(props.isOpen, isAdmin);
    const mobile = useIsMobile();
    const tablet = useIsTablet();
    const overlay = mobile || tablet;
    const content = (
        <>
            <PanelTabs {...navigation} badges={data.badges} overlay={overlay} />
            <div className="flex-1 overflow-hidden">
                <PanelContent
                    active={navigation.active}
                    data={data}
                    isOpen={props.isOpen}
                    userId={user?.id}
                />
            </div>
        </>
    );
    const frame = {
        isOpen: props.isOpen,
        onToggle: props.onToggle,
        children: content,
    };
    if (overlay) return <OverlayFrame {...frame} />;
    return <DesktopFrame {...frame} hasActivity={data.badges.hasActivity} />;
}

// Toggle button for TopBar
/**
 * Renders the ActivityPanelToggle component.
 */
export function ActivityPanelToggle({
    pollingEnabled = true,
}: { pollingEnabled?: boolean } = {}) {
    const { downloadStatus } = useDownloadContext();
    const { unreadCount } = useNotifications({ enabled: pollingEnabled });
    const isMobile = useIsMobile();
    const isTablet = useIsTablet();

    if (isMobile || isTablet) {
        return null;
    }

    const hasActivity =
        unreadCount > 0 || downloadStatus.activeDownloads.length > 0;

    return (
        <button
            onClick={() =>
                window.dispatchEvent(new CustomEvent("toggle-activity-panel"))
            }
            className={cn(
                "relative p-2 rounded-full transition-all",
                "text-white/60 hover:text-white",
            )}
            title="Toggle activity panel"
        >
            <Bell className="w-5 h-5" />
            {hasActivity && (
                <span className="absolute top-1.5 right-2 w-1 h-1 rounded-full bg-brand" />
            )}
        </button>
    );
}
