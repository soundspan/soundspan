/**
 * Artwork that the player shows while the server is unreachable. The device
 * library provider fills it, and the API client reads it.
 */
let artwork: ReadonlyMap<string, string> = new Map();

/** Replaces the artwork. An empty map restores server artwork. */
export function setOfflineArtwork(urls: ReadonlyMap<string, string>): void {
    artwork = urls;
}

/** Returns the object URL of a saved cover, or null. */
export function findOfflineArtwork(coverId: string): string | null {
    return artwork.get(coverId) ?? null;
}
