/** Database facts for the save decision. */
import { prisma } from "../../utils/db";
import { type PriorSave } from "./savePolicy";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PRIOR_REQUESTS = 200;
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Load the newest automatic requests for a song, made for any listener. */
export function loadPriorSaves(songKey: string): Promise<PriorSave[]> {
    return prisma.musicRequest.findMany({
        where: { rgMbid: songKey, origin: "play" },
        select: { status: true, updatedAt: true, cooldownUntil: true },
        orderBy: { updatedAt: "desc" },
        take: MAX_PRIOR_REQUESTS,
    });
}

/** Whether an administrator declined the song's album and the pause still runs. */
export async function isAlbumDeclined(
    rgMbids: readonly string[],
    now: Date,
): Promise<boolean> {
    const real = rgMbids.filter((rgMbid) => MBID.test(rgMbid));
    if (real.length === 0) return false;
    const denied = await prisma.musicRequest.findFirst({
        where: {
            rgMbid: { in: real },
            status: "denied",
            cooldownUntil: { gt: now },
        },
        select: { id: true },
    });
    return denied !== null;
}

/** Count the songs saved for one listener in the last 24 hours. */
export function countRecentSaves(userId: string, now: Date): Promise<number> {
    return prisma.musicRequest.count({
        where: {
            userId,
            origin: "play",
            createdAt: { gt: new Date(now.getTime() - ONE_DAY_MS) },
        },
    });
}

/** The admin who turned saving on, else the oldest admin. Null without one. */
export async function findSaveOwner(
    savePlaysAdminId: string | null | undefined,
): Promise<string | null> {
    const admin = { role: "admin", pendingDeletionAt: null };
    const chosen = savePlaysAdminId
        ? await prisma.user.findFirst({
              where: { ...admin, id: savePlaysAdminId },
              select: { id: true },
          })
        : null;
    if (chosen) return chosen.id;
    const oldest = await prisma.user.findFirst({
        where: admin,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true },
    });
    return oldest?.id ?? null;
}
