import { isApiRecord } from "./responseFields";

function invalid(): never {
    throw new Error("Invalid browse response");
}

function fields(value: unknown) {
    if (!isApiRecord(value)) invalid();
    return value;
}

function list<T>(
    value: unknown,
    read: (item: Record<string, unknown>) => T,
): T[] {
    if (!Array.isArray(value)) invalid();
    return value.map((item: unknown) => read(fields(item)));
}

function text(value: unknown) {
    if (typeof value !== "string") invalid();
    return value;
}

function nullableText(value: unknown) {
    return value === null ? null : text(value);
}

function playlistId(value: unknown) {
    const id = text(value);
    if (id.length === 0) invalid();
    return id;
}

// The TIDAL shelf contract uses subtitle. Mix previews use subTitle.
function shelfItem(item: Record<string, unknown>) {
    const { playlistId, mixId, albumId, subtitle } = item;
    return {
        type: text(item.type),
        title: text(item.title),
        thumbnailUrl: nullableText(item.thumbnailUrl),
        ...(playlistId === undefined ? {} : { playlistId: text(playlistId) }),
        ...(mixId === undefined ? {} : { mixId: text(mixId) }),
        ...(albumId === undefined ? {} : { albumId: text(albumId) }),
        ...(subtitle === undefined ? {} : { subtitle: text(subtitle) }),
    };
}

/** Read one validated shelf collection from Home or Explore. */
export function readTidalShelves(input: unknown) {
    return {
        shelves: list(fields(input).shelves, (shelf) => ({
            title: text(shelf.title),
            contents: list(shelf.contents, shelfItem),
        })),
    };
}

function category(item: Record<string, unknown>) {
    if (typeof item.hasPlaylists !== "boolean") invalid();
    return {
        name: text(item.name),
        path: text(item.path),
        hasPlaylists: item.hasPlaylists,
        imageUrl: nullableText(item.imageUrl),
    };
}

/** Read the TIDAL genre groups for this connection. */
export function readTidalGenres(input: unknown) {
    return { genres: list(fields(input).genres, category) };
}

/** Read the TIDAL mood groups for this connection. */
export function readTidalMoods(input: unknown) {
    return { moods: list(fields(input).moods, category) };
}

/** Keep the fields used on the listener's TIDAL mix cards. */
export function readTidalMixes(input: unknown) {
    return {
        mixes: list(fields(input).mixes, (mix) => ({
            mixId: text(mix.mixId),
            title: text(mix.title),
            subTitle: text(mix.subTitle),
            thumbnailUrl: nullableText(mix.thumbnailUrl),
        })),
    };
}

function thumbnail(item: Record<string, unknown>) {
    if (typeof item.width !== "number" || !Number.isFinite(item.width))
        invalid();
    return { url: text(item.url), width: item.width };
}

/** Read only the listener's public mix metadata and image candidates. */
export function readYtMusicMixes(input: unknown) {
    return {
        mixes: list(fields(input).mixes, (mix) => ({
            playlistId: playlistId(mix.playlistId),
            title: text(mix.title),
            description: text(mix.description),
            count: nullableText(mix.count),
            thumbnails: list(mix.thumbnails, thumbnail),
        })),
    };
}
