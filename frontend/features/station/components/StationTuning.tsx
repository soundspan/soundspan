"use client";

import { Check } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { FilterPills } from "@/components/ui/FilterPills";
import type { StationSettings, StationSourceMode } from "@/lib/api/station";
import { useStationSettings } from "../hooks/useStationSettings";
import { describeDiscovery, describeEnergy } from "../stationLabels";
import { StationSlider } from "./StationSlider";

const SOURCE_OPTIONS: { value: StationSourceMode; label: string }[] = [
    { value: "LIBRARY", label: "My library" },
    { value: "ALL", label: "All sources" },
];
const SOURCE_HINTS: Record<StationSourceMode, string> = {
    LIBRARY: "Plays only files stored on this server.",
    ALL: "Adds servers you are connected to and songs you liked on TIDAL or YouTube Music.",
};

interface TuningProps {
    settings: StationSettings;
    onChange: (change: Partial<StationSettings>) => void;
}

function EnergyControl({ settings, onChange }: TuningProps) {
    const { energy } = settings;
    return (
        <div className="space-y-2">
            <StationSlider
                label="Energy"
                lowLabel="Calm"
                highLabel="Energetic"
                value={energy ?? 50}
                valueText={describeEnergy(energy)}
                onChange={(value) => onChange({ energy: value })}
            />
            <Button
                variant="secondary"
                className="min-h-10"
                aria-pressed={energy === null}
                onClick={() =>
                    onChange({ energy: energy === null ? 50 : null })
                }
            >
                {energy === null && (
                    <Check className="mr-2 h-4 w-4" aria-hidden="true" />
                )}
                Any energy
            </Button>
        </div>
    );
}

function SourceControl({ settings, onChange }: TuningProps) {
    return (
        <div className="space-y-2">
            <h3 className="text-sm font-medium text-white">Music from</h3>
            <FilterPills
                size="segmented"
                aria-label="Music from"
                options={SOURCE_OPTIONS}
                value={settings.sources}
                onChange={(sources) => onChange({ sources })}
                className="w-fit [&>button]:min-h-10"
            />
            <p className="text-sm text-white/60">
                {SOURCE_HINTS[settings.sources]}
            </p>
        </div>
    );
}

/** Edit the station tuning. Changes are saved after a short pause. */
export function StationTuning({ userId }: { userId: string }) {
    const { settings, isError, refetch, update } = useStationSettings(userId);
    if (!settings) {
        if (!isError) return null;
        return (
            <div className="flex flex-wrap items-center gap-3 text-sm text-white/60">
                <p>Could not load the station settings.</p>
                <Button className="min-h-10" onClick={() => void refetch()}>
                    Try again
                </Button>
            </div>
        );
    }
    const discovery = 100 - settings.familiarity;
    return (
        <div className="space-y-4">
            <div className="grid gap-6 md:grid-cols-2">
                <StationSlider
                    label="Variety"
                    lowLabel="Familiar"
                    highLabel="Discovery"
                    value={discovery}
                    valueText={describeDiscovery(discovery)}
                    onChange={(value) => update({ familiarity: 100 - value })}
                />
                <EnergyControl settings={settings} onChange={update} />
            </div>
            <SourceControl settings={settings} onChange={update} />
            <p className="text-sm text-white/60">
                Changes apply to the next songs. The current song and songs you
                added stay.
            </p>
        </div>
    );
}
