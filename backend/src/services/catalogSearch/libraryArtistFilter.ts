import { prisma } from "../../utils/db";

/** Fold an artist name for comparison with library names. */
export function foldArtistName(value: unknown): string {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Drop the found artists that the library already lists by name. */
export async function withoutLibraryArtists<Row extends { name?: unknown }>(
    artists: Row[],
): Promise<Row[]> {
    const names = [
        ...new Set(
            artists
                .map(({ name }) =>
                    typeof name === "string" ? name.trim() : "",
                )
                .filter(Boolean),
        ),
    ];
    if (names.length === 0) return artists;
    const libraryArtists = await prisma.artist.findMany({
        where: {
            OR: names.map((name) => ({
                name: { equals: name, mode: "insensitive" as const },
            })),
        },
        select: { name: true },
    });
    const owned = new Set(
        libraryArtists.map((artist) => foldArtistName(artist.name)),
    );
    return artists.filter((artist) => !owned.has(foldArtistName(artist.name)));
}
