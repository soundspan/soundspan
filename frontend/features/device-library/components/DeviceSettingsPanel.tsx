"use client";

import { useId } from "react";
import { ControlSelect } from "@/components/ui/ControlSelect";
import { SectionHeader } from "@/components/layout/SectionHeader";
import { formatBytes } from "@/features/library-health/format";
import type { DeviceLibraryState } from "@/lib/deviceLibrary/library";
import { deviceLibrary } from "@/lib/deviceLibrary/runtime";
import { sumBytes } from "@/lib/deviceLibrary/transferPolicy";
import type { DeviceQuality } from "@/lib/deviceLibrary/types";
import { BUDGET_OPTIONS, QUALITY_LABELS } from "../deviceLibraryModel";
import { runDeviceAction } from "../deviceActions";

function StorageMeter({ used, budget }: { used: number; budget: number }) {
    const percent = Math.min(100, Math.round((used / budget) * 100));
    return (
        <div>
            <p className="text-sm text-white">
                {formatBytes(used)} of {formatBytes(budget)} used
            </p>
            <div
                role="progressbar"
                aria-label="Budget used"
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
                className="mt-2 h-2 overflow-hidden rounded-full bg-white/10"
            >
                <div
                    className="h-full bg-brand"
                    style={{ width: `${percent}%` }}
                />
            </div>
        </div>
    );
}

function PersistenceNote({ isPersistent }: { isPersistent: boolean | null }) {
    if (isPersistent === null) return null;
    return (
        <p className="text-sm text-gray-400">
            {isPersistent
                ? "This browser agreed to keep saved music until you remove it."
                : "This browser can delete saved music when the device runs low on space. Installing soundspan as an app makes that less likely."}
        </p>
    );
}

/** Budget, quality and storage facts of this device. */
export function DeviceSettingsPanel({ state }: { state: DeviceLibraryState }) {
    const budgetId = useId();
    const qualityId = useId();
    const { settings, space, files, isPersistent } = state;
    if (!settings) return null;
    const budgets = [...new Set([...BUDGET_OPTIONS, settings.budgetBytes])];
    budgets.sort((a, b) => a - b);
    return (
        <section aria-label="Device storage" className="mb-8 space-y-4">
            <SectionHeader title="Storage" size="sm" />
            <StorageMeter
                used={sumBytes(files)}
                budget={settings.budgetBytes}
            />
            {space && (
                <p className="text-sm text-gray-400">
                    {formatBytes(
                        Math.max(0, space.quotaBytes - space.usageBytes),
                    )}{" "}
                    free for this site, as estimated by the browser
                </p>
            )}
            <PersistenceNote isPersistent={isPersistent} />
            <div className="flex flex-wrap gap-4">
                <label htmlFor={budgetId} className="text-sm text-gray-400">
                    <span className="mb-1 block">Budget</span>
                    <ControlSelect
                        id={budgetId}
                        className="min-h-10"
                        value={settings.budgetBytes}
                        onChange={(event) =>
                            runDeviceAction(
                                deviceLibrary.updateSettings({
                                    budgetBytes: Number(event.target.value),
                                }),
                            )
                        }
                    >
                        {budgets.map((bytes) => (
                            <option key={bytes} value={bytes}>
                                {formatBytes(bytes)}
                            </option>
                        ))}
                    </ControlSelect>
                </label>
                <label htmlFor={qualityId} className="text-sm text-gray-400">
                    <span className="mb-1 block">Quality of new saves</span>
                    <ControlSelect
                        id={qualityId}
                        className="min-h-10"
                        value={settings.quality}
                        onChange={(event) =>
                            runDeviceAction(
                                deviceLibrary.updateSettings({
                                    quality: event.target
                                        .value as DeviceQuality,
                                }),
                            )
                        }
                    >
                        {Object.entries(QUALITY_LABELS).map(
                            ([value, label]) => (
                                <option key={value} value={value}>
                                    {label}
                                </option>
                            ),
                        )}
                    </ControlSelect>
                </label>
            </div>
        </section>
    );
}
