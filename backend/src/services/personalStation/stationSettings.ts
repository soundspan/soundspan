/** Stored tuning of the personal station, one row per listener. */
import { prisma } from "../../utils/db";
import { DEFAULT_STATION_TUNING, type StationTuning } from "./stationTypes";

const tuningSelect = {
    familiarity: true,
    energy: true,
    sources: true,
} as const;

/** Read the listener's tuning, or the defaults when nothing was saved. */
export async function loadStationTuning(
    userId: string,
): Promise<StationTuning> {
    const saved = await prisma.personalStationSettings.findUnique({
        where: { userId },
        select: tuningSelect,
    });
    return saved ?? DEFAULT_STATION_TUNING;
}

/** Replace the listener's tuning. */
export function saveStationTuning(
    userId: string,
    tuning: StationTuning,
): Promise<StationTuning> {
    const { familiarity, energy, sources } = tuning;
    const values = { familiarity, energy, sources };
    return prisma.personalStationSettings.upsert({
        where: { userId },
        create: { userId, ...values },
        update: values,
        select: tuningSelect,
    });
}
