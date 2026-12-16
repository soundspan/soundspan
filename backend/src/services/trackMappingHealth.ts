import type { Prisma } from "@prisma/client";
import { z } from "zod";

const MAX_CANDIDATES = 100;
const position = z.object({ createdAt: z.date(), id: z.string() });

/** Last examined position when a full page contains a failed check. */
export type MappingPosition = z.infer<typeof position>;

const id = z.string().min(1);
const candidate = z
    .object({
        id,
        trackId: id.nullable(),
        trackTidalId: id.nullable(),
        trackYtMusicId: id.nullable(),
    })
    .refine((row) => row.trackTidalId !== null || row.trackYtMusicId !== null);

// A null key is valid after SetNull. Test the related row, not just the
// scalar foreign key. Apply the same check to the conditional write.
const missingTarget = {
    stale: false,
    OR: [
        { trackTidalId: { not: null }, trackTidal: { isNot: {} } },
        { trackYtMusicId: { not: null }, trackYtMusic: { isNot: {} } },
    ],
} satisfies Prisma.TrackMappingWhereInput;

function pendingAfter(after?: MappingPosition): Prisma.TrackMappingWhereInput {
    if (!after) return missingTarget;
    // Use the values rather than a cursor row that a repair can remove.
    return {
        ...missingTarget,
        AND: [
            {
                OR: [
                    { createdAt: { gt: after.createdAt } },
                    { createdAt: after.createdAt, id: { gt: after.id } },
                ],
            },
        ],
    };
}

/** Retire one page of broken links. Healthy rows never consume a slot. */
export async function retireOrphanedMappings(
    db: Pick<Prisma.TransactionClient, "trackMapping">,
    checkedAt: Date,
    after?: MappingPosition,
) {
    const rows = await db.trackMapping.findMany({
        where: pendingAfter(after),
        select: {
            id: true,
            createdAt: true,
            trackId: true,
            trackTidalId: true,
            trackYtMusicId: true,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: MAX_CANDIDATES,
    });
    let marked = 0;
    let failed = 0;
    let next: MappingPosition | undefined;
    for (let i = 0; i < MAX_CANDIDATES && i < rows.length; i++) {
        const cursor = position.safeParse(rows[i]);
        if (cursor.success) next = cursor.data;
        const parsed = candidate.safeParse(rows[i]);
        if (!parsed.success) {
            failed++;
            continue;
        }
        try {
            const result = await db.trackMapping.updateMany({
                where: { ...missingTarget, ...parsed.data },
                data: { stale: true, staleAt: checkedAt },
            });
            marked += result.count;
        } catch {
            // A bad row must not prevent the rest of the page from completing.
            failed++;
        }
    }
    // Successful updates remove themselves. Skip past persistent failures
    // for one sweep, then retry them from the beginning.
    return {
        marked,
        failed,
        next: failed && rows.length === MAX_CANDIDATES ? next : undefined,
    };
}
