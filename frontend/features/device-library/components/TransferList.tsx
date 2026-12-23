"use client";

import { RotateCw, X } from "lucide-react";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { Button } from "@/components/ui/Button";
import {
    toKeyText,
    type ActiveTransfer,
    type DeviceLibraryState,
} from "@/lib/deviceLibrary/library";
import { deviceLibrary } from "@/lib/deviceLibrary/runtime";
import type { DeviceTransfer } from "@/lib/deviceLibrary/types";
import { FAILURE_MESSAGES } from "../deviceLibraryModel";
import { runDeviceAction } from "../deviceActions";

const ACTION_CLASS = "h-10 w-10 rounded-full";

function describeTransfer(
    transfer: DeviceTransfer,
    active: ActiveTransfer | null,
): string {
    if (transfer.failure) return FAILURE_MESSAGES[transfer.failure];
    if (!active) return "Waiting";
    const percent = Math.floor(
        (active.receivedBytes / active.totalBytes) * 100,
    );
    return `Saving, ${percent}%`;
}

function TransferRow({
    transfer,
    active,
}: {
    transfer: DeviceTransfer;
    active: ActiveTransfer | null;
}) {
    const { title, artist } = transfer.track;
    return (
        <li className="flex items-center gap-3 py-2">
            <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-white">
                    {title}
                </p>
                <p className="truncate text-xs text-gray-400">
                    {artist.name} · {describeTransfer(transfer, active)}
                </p>
            </div>
            {transfer.failure && (
                <Button
                    variant="icon"
                    className={ACTION_CLASS}
                    aria-label={`Retry ${title}`}
                    onClick={() =>
                        runDeviceAction(deviceLibrary.retry([transfer]))
                    }
                >
                    <RotateCw className="h-4 w-4" />
                </Button>
            )}
            <Button
                variant="icon"
                className={ACTION_CLASS}
                aria-label={`Cancel ${title}`}
                onClick={() =>
                    runDeviceAction(deviceLibrary.cancel([transfer]))
                }
            >
                <X className="h-4 w-4" />
            </Button>
        </li>
    );
}

/** Unfinished saves. None of them can be played. */
export function TransferList({ state }: { state: DeviceLibraryState }) {
    const { transfers, active } = state;
    if (transfers.length === 0) return null;
    const hasFailures = transfers.some(({ failure }) => failure !== null);
    return (
        <section aria-label="Saving" className="mb-8">
            <SectionHeader
                title="Saving"
                size="sm"
                description="Keep soundspan open until all tracks are saved."
                rightAction={
                    <div className="flex gap-2">
                        {hasFailures && (
                            <Button
                                className="min-h-10"
                                onClick={() =>
                                    runDeviceAction(deviceLibrary.retry())
                                }
                            >
                                Retry all
                            </Button>
                        )}
                        <Button
                            variant="ghost"
                            className="min-h-10"
                            onClick={() =>
                                runDeviceAction(deviceLibrary.cancel(transfers))
                            }
                        >
                            Cancel all
                        </Button>
                    </div>
                }
            />
            <ul className="divide-y divide-white/5">
                {transfers.map((transfer) => {
                    const key = toKeyText(transfer);
                    return (
                        <TransferRow
                            key={key}
                            transfer={transfer}
                            active={active?.key === key ? active : null}
                        />
                    );
                })}
            </ul>
        </section>
    );
}
