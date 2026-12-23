/**
 * Pure rules for telling when two rows hold the same recording. Only stored
 * evidence counts: a federation link, an active provider mapping, a MusicBrainz
 * recording id or an audio hash. Titles never count, so a live version or a
 * remix stays a different recording.
 */

/** Identity columns of a library track. */
export interface TrackIdentityRow {
    id: string;
    dedupOfTrackId: string | null;
    recordingMbid: string | null;
    audioHash: string | null;
    mappings: readonly {
        trackTidalId: string | null;
        trackYtMusicId: string | null;
    }[];
}

/** Identity columns of a provider track row. */
export interface ProviderIdentityRow {
    id: string;
    /** Active mappings. One can join TIDAL and YouTube Music without a track. */
    mappings: readonly MappingIdentityRow[];
}

/** Row ids that one active mapping joins. */
export interface MappingIdentityRow {
    trackId: string | null;
    trackTidalId?: string | null;
    trackYtMusicId?: string | null;
}

/** Key of a library track row. */
export const trackKey = (id: string): string => `track:${id}`;

/** Every row that a mapping joins. */
export function mappingIdentityKeys(row: MappingIdentityRow): string[] {
    return [
        ...(row.trackId ? [trackKey(row.trackId)] : []),
        ...(row.trackTidalId ? [`tidal:${row.trackTidalId}`] : []),
        ...(row.trackYtMusicId ? [`youtube:${row.trackYtMusicId}`] : []),
    ];
}

/** Every identity that a library track is known by. */
export function trackIdentityKeys(row: TrackIdentityRow): string[] {
    return [
        trackKey(row.id),
        ...(row.dedupOfTrackId ? [trackKey(row.dedupOfTrackId)] : []),
        ...(row.recordingMbid ? [`mbid:${row.recordingMbid}`] : []),
        ...(row.audioHash ? [`hash:${row.audioHash}`] : []),
        ...row.mappings.flatMap((mapping) =>
            mappingIdentityKeys({ trackId: null, ...mapping }),
        ),
    ];
}

/** Every identity that a provider track is known by. */
export function providerIdentityKeys(
    provider: "tidal" | "youtube",
    row: ProviderIdentityRow,
): string[] {
    return [
        `${provider}:${row.id}`,
        ...row.mappings.flatMap(mappingIdentityKeys),
    ];
}

/** Distinct values of one identity kind, such as every `track` id. */
export function identityValues(
    keys: readonly string[],
    kind: string,
): string[] {
    const prefix = `${kind}:`;
    const values = keys
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    return [...new Set(values)];
}

/** Whether a recording has at least one of the given identities. */
export function hasAnyKey(
    item: { keys: readonly string[] },
    keys: ReadonlySet<string>,
): boolean {
    return item.keys.some((key) => keys.has(key));
}

/**
 * Group items that share an identity, directly or through another item. Groups
 * keep the order of their first item.
 */
export function groupByRecording<T extends { keys: readonly string[] }>(
    items: readonly T[],
): T[][] {
    const parent = new Map<string, string>();
    const rootOf = (key: string): string => {
        let root = key;
        for (
            let next = parent.get(root);
            next !== undefined && next !== root;
            next = parent.get(root)
        ) {
            root = next;
        }
        return root;
    };
    for (const { keys } of items) {
        for (const key of keys) parent.set(rootOf(key), rootOf(keys[0]));
    }
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const root = rootOf(item.keys[0]);
        const group = groups.get(root);
        if (group) group.push(item);
        else groups.set(root, [item]);
    }
    return [...groups.values()];
}
