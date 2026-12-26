"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
    EllipsisVertical,
    Link as LinkIcon,
    ListEnd,
    ListPlus,
    Map as MapIcon,
    Plus,
    Share2,
    User,
    Disc3,
    AudioWaveform,
    Radio,
} from "lucide-react";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import { cn } from "@/utils/cn";
import { useAudioControls } from "@/lib/audio-controls-context";
import type { Track } from "@/lib/audio-state-context";
import { PlaylistSelector } from "@/components/ui/PlaylistSelector";
import { ShareLinkModal } from "@/components/ui/ShareLinkModal";
import { getArtistHref } from "@/utils/artistRoute";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { isRemoteTrack, toAddToPlaylistRef } from "@/lib/trackRef";
import { canShareTrack } from "@/lib/shareLinks";

interface TrackOverflowMenuProps {
    track: Track;
    /** Feature flags for which menu items to show */
    /** False for songs that only a catalog lists. The server cannot share them. */
    isShareable?: boolean;
    showPlayNext?: boolean;
    showAddToQueue?: boolean;
    showAddToPlaylist?: boolean;
    showGoToArtist?: boolean;
    showGoToAlbum?: boolean;
    showMatchVibe?: boolean;
    showVibeMap?: boolean;
    showStartRadio?: boolean;
    /** Extra menu items injected before/after the standard items */
    extraItemsBefore?: React.ReactNode;
    extraItemsAfter?: React.ReactNode;
    /** Styling */
    className?: string;
    triggerClassName?: string;
    menuClassName?: string;
}

/**
 * Renders the TrackOverflowMenu component.
 */
export function TrackOverflowMenu({
    track,
    isShareable = true,
    showPlayNext = true,
    showAddToQueue = true,
    showAddToPlaylist = true,
    showGoToArtist = true,
    showGoToAlbum = true,
    showMatchVibe = true,
    showVibeMap = true,
    showStartRadio = true,
    extraItemsBefore,
    extraItemsAfter,
    className,
    triggerClassName,
    menuClassName,
}: TrackOverflowMenuProps) {
    const [isOpen, setIsOpen] = useState(false);
    const [isPlaylistSelectorOpen, setIsPlaylistSelectorOpen] = useState(false);
    const [isShareModalOpen, setIsShareModalOpen] = useState(false);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const router = useRouter();
    const controls = useAudioControls();
    const isRemote = isRemoteTrack(track);

    // Without a server only the queue actions can work.
    const canReachServer = !useServerUnreachable();
    const effectiveShowMatchVibe = showMatchVibe && !isRemote && canReachServer;
    const effectiveShowVibeMap = showVibeMap && !isRemote && canReachServer;
    const showShare = isShareable && canShareTrack(track) && canReachServer;

    // Artist href
    const artistHref = track.artist
        ? getArtistHref({
              id: track.artist.id,
              name: track.artist.name,
              mbid: track.artist.mbid,
          })
        : null;

    // Album href
    const albumHref = track.album?.id ? `/album/${track.album.id}` : null;

    // Song deep link — the album page consumes ?track= by scrolling to the
    // row and starting playback. Only local tracks with album identity have
    // a stable URL to hand out.
    const trackLinkPath =
        !isRemote && track.album?.id
            ? `/album/${track.album.id}?track=${encodeURIComponent(track.id)}`
            : null;

    // Outside click and escape handlers
    useEffect(() => {
        if (!isOpen) return;

        const handleOutsideClick = (event: MouseEvent) => {
            if (
                menuRef.current &&
                !menuRef.current.contains(event.target as Node)
            ) {
                setIsOpen(false);
            }
        };

        const handleEscape = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setIsOpen(false);
            }
        };

        document.addEventListener("mousedown", handleOutsideClick);
        document.addEventListener("keydown", handleEscape);

        return () => {
            document.removeEventListener("mousedown", handleOutsideClick);
            document.removeEventListener("keydown", handleEscape);
        };
    }, [isOpen]);

    const handleToggle = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        setIsOpen((prev) => !prev);
    }, []);

    const closeMenu = useCallback(() => setIsOpen(false), []);

    const handlePlayNext = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            controls.playNext(track);
            closeMenu();
        },
        [track, controls, closeMenu],
    );

    const handleAddToQueue = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            controls.addToQueue(track);
            closeMenu();
        },
        [track, controls, closeMenu],
    );

    const handleAddToPlaylist = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            setIsPlaylistSelectorOpen(true);
        },
        [closeMenu],
    );

    const handleShare = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            setIsShareModalOpen(true);
        },
        [closeMenu],
    );

    const handleSelectPlaylist = useCallback(
        async (playlistId: string) => {
            await api.addTrackToPlaylist(playlistId, toAddToPlaylistRef(track));
            toast.success(`Added "${track.title}" to playlist`);
        },
        [track],
    );

    const handleCopyTrackLink = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            if (!trackLinkPath) return;
            const url = `${window.location.origin}${trackLinkPath}`;
            void navigator.clipboard.writeText(url).then(
                () => toast.success("Song link copied"),
                () => toast.error("Could not copy the song link"),
            );
        },
        [trackLinkPath, closeMenu],
    );

    const handleGoToArtist = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            if (artistHref) {
                router.push(artistHref);
            }
            closeMenu();
        },
        [artistHref, router, closeMenu],
    );

    const handleGoToAlbum = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            if (albumHref) {
                router.push(albumHref);
            }
            closeMenu();
        },
        [albumHref, router, closeMenu],
    );

    const handleMatchVibe = useCallback(
        async (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            await controls.startVibeMode({ track });
        },
        [track, controls, closeMenu],
    );

    const handleShowVibeMap = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            router.push(`/vibe?trackId=${encodeURIComponent(track.id)}`);
        },
        [track.id, router, closeMenu],
    );

    const handleStartRadio = useCallback(
        async (e: React.MouseEvent) => {
            e.stopPropagation();
            closeMenu();
            try {
                let response;

                if (isRemote && track.artist?.name) {
                    response = await api.getRadioTracks(
                        "artist-name",
                        track.artist.name,
                    );
                } else if (track.artist?.id) {
                    response = await api.getRadioTracks(
                        "artist",
                        track.artist.id,
                    );
                }

                if (!response) {
                    toast.error(
                        "Artist information is required to start radio",
                    );
                    return;
                }

                if (response.tracks.length > 0) {
                    const filtered = response.tracks.filter(
                        (t) => t.id !== track.id,
                    );
                    controls.playTracks([track, ...filtered], 0);
                    toast.success(
                        `Playing ${track.artist.name} Radio (${filtered.length} tracks)`,
                    );
                } else {
                    toast.error(
                        "Not enough similar music in your library for artist radio",
                    );
                }
            } catch {
                toast.error("Failed to start artist radio");
            }
        },
        [track, controls, closeMenu, isRemote],
    );

    return (
        <>
            <div
                ref={menuRef}
                className={cn(
                    "relative flex items-center justify-center",
                    className,
                )}
            >
                <button
                    type="button"
                    onClick={handleToggle}
                    className={cn(
                        "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 rounded-full p-2 transition-colors",
                        isOpen
                            ? "bg-[#2a2a2a] text-white"
                            : "text-gray-400 hover:bg-[#2a2a2a] hover:text-white",
                        triggerClassName,
                    )}
                    aria-label="Track actions"
                    aria-expanded={isOpen}
                    aria-haspopup="menu"
                    title="Track actions"
                >
                    <EllipsisVertical className="h-4 w-4" />
                </button>

                {isOpen && (
                    <div
                        className={cn(
                            "absolute right-0 top-full z-30 mt-1 min-w-[180px] rounded-md border border-white/10 bg-[#111111] p-1 shadow-xl",
                            menuClassName,
                        )}
                        role="menu"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                    >
                        {extraItemsBefore}

                        {showPlayNext && (
                            <MenuButton
                                onClick={handlePlayNext}
                                icon={<ListEnd className="h-4 w-4" />}
                                label="Play next"
                            />
                        )}

                        {showAddToQueue && (
                            <MenuButton
                                onClick={handleAddToQueue}
                                icon={<ListPlus className="h-4 w-4" />}
                                label="Add to queue"
                            />
                        )}

                        {showAddToPlaylist && canReachServer && (
                            <MenuButton
                                onClick={handleAddToPlaylist}
                                icon={<Plus className="h-4 w-4" />}
                                label="Add to playlist"
                            />
                        )}

                        {showShare && (
                            <MenuButton
                                onClick={handleShare}
                                icon={<Share2 className="h-4 w-4" />}
                                label="Share"
                            />
                        )}

                        {trackLinkPath && (
                            <MenuButton
                                onClick={handleCopyTrackLink}
                                icon={<LinkIcon className="h-4 w-4" />}
                                label="Copy link to song"
                            />
                        )}

                        {showGoToArtist && canReachServer && artistHref && (
                            <MenuButton
                                onClick={handleGoToArtist}
                                icon={<User className="h-4 w-4" />}
                                label="Go to artist"
                            />
                        )}

                        {showGoToAlbum && canReachServer && albumHref && (
                            <MenuButton
                                onClick={handleGoToAlbum}
                                icon={<Disc3 className="h-4 w-4" />}
                                label="Go to album"
                            />
                        )}

                        {effectiveShowMatchVibe && track.id && (
                            <MenuButton
                                onClick={handleMatchVibe}
                                icon={<AudioWaveform className="h-4 w-4" />}
                                label="Match Vibe"
                            />
                        )}

                        {effectiveShowVibeMap && track.id && (
                            <MenuButton
                                onClick={handleShowVibeMap}
                                icon={<MapIcon className="h-4 w-4" />}
                                label="Show on Vibe Map"
                            />
                        )}

                        {showStartRadio &&
                            canReachServer &&
                            ((isRemote && track.artist?.name) ||
                                (!isRemote && track.artist?.id)) && (
                                <MenuButton
                                    onClick={handleStartRadio}
                                    icon={<Radio className="h-4 w-4" />}
                                    label="Start Radio"
                                />
                            )}

                        {extraItemsAfter}
                    </div>
                )}
            </div>

            <PlaylistSelector
                isOpen={isPlaylistSelectorOpen}
                onClose={() => setIsPlaylistSelectorOpen(false)}
                onSelectPlaylist={handleSelectPlaylist}
            />
            <ShareLinkModal
                isOpen={isShareModalOpen}
                onClose={() => setIsShareModalOpen(false)}
                resourceType="track"
                resourceId={track.id}
                resourceName={track.title}
            />
        </>
    );
}

/** Shared menu item button */
function MenuButton({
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

/** Re-export MenuButton for use in extraItemsBefore/After slots */
export { MenuButton as TrackMenuButton };
