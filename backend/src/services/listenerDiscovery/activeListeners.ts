import { prisma } from "../../utils/db";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_DAYS = 30;
const MAX_LISTENERS = 500;

/** Listeners with a recent play, most recent first. */
export async function loadActiveListeners(now: Date): Promise<string[]> {
    const rows = await prisma.play.groupBy({
        by: ["userId"],
        where: {
            playedAt: { gte: new Date(now.getTime() - ACTIVE_DAYS * DAY_MS) },
        },
        _max: { playedAt: true },
        orderBy: { _max: { playedAt: "desc" } },
        take: MAX_LISTENERS,
    });
    return rows.map((row) => row.userId);
}
