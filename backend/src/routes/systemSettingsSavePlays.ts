import { z } from "zod";
import { prisma } from "../utils/db";

/** Settings fields that control saving played songs to the library. */
export const savePlaysSettingsFields = {
    saveTidalPlays: z.boolean().optional(),
    saveYoutubePlays: z.boolean().optional(),
    upgradeYoutubeSongs: z.boolean().optional(),
};

type SavePlaysUpdate = {
    saveTidalPlays?: boolean;
    saveYoutubePlays?: boolean;
};

/**
 * Name the acting admin as the owner of automatic song downloads when this
 * save turns a provider on. A client can send settings that it did not change,
 * so an already enabled provider keeps its owner.
 */
export async function savePlaysOwnerUpdate(
    update: SavePlaysUpdate,
    adminId: string,
): Promise<{ savePlaysAdminId?: string }> {
    if (!update.saveTidalPlays && !update.saveYoutubePlays) return {};
    const current = await prisma.systemSettings.findUnique({
        where: { id: "default" },
        select: { saveTidalPlays: true, saveYoutubePlays: true },
    });
    const turnedOn =
        (update.saveTidalPlays && !current?.saveTidalPlays) ||
        (update.saveYoutubePlays && !current?.saveYoutubePlays);
    return turnedOn ? { savePlaysAdminId: adminId } : {};
}
