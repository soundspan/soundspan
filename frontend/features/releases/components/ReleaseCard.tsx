"use client";

import { Disc3 } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { NotInterestedButton } from "@/components/ui/NotInterestedButton";
import { PlayableCard } from "@/components/ui/PlayableCard";
import { useNearViewport } from "@/hooks/useNearViewport";
import { api } from "@/lib/api";
import type { ReleaseItem } from "@/lib/api/recommendations";
import type { ReleaseAcquisition } from "../hooks/useReleaseAcquisition";
import { useReleaseCover } from "../hooks/useReleases";
import { describeRelease } from "../releaseText";

interface ReleaseCardProps {
    release: ReleaseItem;
    index: number;
    acquisition: ReleaseAcquisition;
    onHide: (release: ReleaseItem) => void;
}

/** One release with its cover, one action and a button to hide it. */
export function ReleaseCard({
    release,
    index,
    acquisition,
    onHide,
}: ReleaseCardProps) {
    const { ref, isNear } = useNearViewport<HTMLDivElement>(
        release.coverPending,
    );
    const cover = useReleaseCover(release, isNear);
    const action = acquisition.actionOf(release);
    return (
        <div ref={ref} className="group relative">
            <PlayableCard
                href={`/album/${release.albumMbid}`}
                coverArt={cover && api.getCoverArtUrl(cover, 300)}
                title={release.title}
                subtitle={release.artistCredit}
                detail={describeRelease(release)}
                placeholderIcon={<Disc3 className="w-12 h-12 text-gray-400" />}
                showPlayButton={false}
                badge={
                    action === "upcoming" ? <Badge>Coming soon</Badge> : action
                }
                isDownloading={acquisition.isDownloading(release)}
                isRequesting={acquisition.isRequesting(release)}
                onDownload={(event) => acquisition.download(release, event)}
                onRequest={() => acquisition.request(release)}
                tvCardIndex={index}
            />
            <NotInterestedButton
                name={release.title}
                onClick={() => onHide(release)}
            />
        </div>
    );
}
