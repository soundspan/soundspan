import { z } from "zod";
import { prisma } from "../utils/db";

async function isCurrentUser(id: string | null): Promise<boolean> {
    if (id === null) return true;
    const user = await prisma.user.findUnique({
        where: { id, pendingDeletionAt: null },
        select: { id: true },
    });
    return user !== null;
}

/** Optional update of the user who owns the Audiobookshelf API key. Null names nobody. */
export const audiobookshelfProgressUserSchema = z
    .string()
    .nullable()
    .refine(isCurrentUser, "Choose an existing user")
    .optional();
