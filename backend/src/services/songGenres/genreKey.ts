/**
 * The genres of a song: its tags and analyzer genres, and the stored and edited
 * genres of its artist. Every feature that asks for the genre of a song uses
 * this rule.
 */
import type { Prisma } from "@prisma/client";
import { MAX_GENRE_LENGTH } from "../listenerTaste/tastePolicy";

/** The columns of a song that hold genres. */
interface SongTags {
    lastfmTags: string[];
    essentiaGenres: string[];
}

/** The columns of an artist that hold genres for all its songs. */
interface ArtistGenres {
    genres: Prisma.JsonValue;
    userGenres: Prisma.JsonValue;
}

/**
 * Folds a stored tag to the form that its spellings share. Returns null for a
 * tag that the genre catalog leaves out. The catalog groups with PostgreSQL
 * `LOWER`, which depends on the locale of the database. This form joins
 * everything that any locale joins: also the dotted capital I, and both forms
 * of a small sigma.
 */
export function toGenreKey(tag: unknown): string | null {
    if (typeof tag !== "string") return null;
    const label = tag.trim();
    if (label === "" || label.startsWith("_")) return null;
    const key = label
        .toLowerCase()
        .replace(/i\u0307/g, "i")
        .replace(/ς/g, "σ");
    return Array.from(key).length > MAX_GENRE_LENGTH ? null : key;
}

/** Folds tags to their distinct genre keys. */
export function toGenreKeys(tags: Iterable<unknown>): Set<string> {
    return new Set(Array.from(tags, toGenreKey).filter((key) => key !== null));
}

const jsonTags = (value: Prisma.JsonValue): Prisma.JsonValue[] =>
    Array.isArray(value) ? value : [];

/** The tags of a song as they are stored. Old rows can hold no list. */
export const songTags = (song: SongTags): string[] => [
    ...(song.lastfmTags ?? []),
    ...(song.essentiaGenres ?? []),
];

/** The genres of an artist as they are stored. */
export const artistTags = (artist: ArtistGenres): Prisma.JsonValue[] => [
    ...jsonTags(artist.genres),
    ...jsonTags(artist.userGenres),
];
