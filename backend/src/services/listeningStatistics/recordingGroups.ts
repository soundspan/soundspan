import type { RecordingCopy } from "./recordingCopy";

class DisjointSets {
    readonly #parents = new Map<string, string>();

    find(key: string): string {
        let root = key;
        for (
            let parent = this.#parents.get(root);
            parent !== undefined;
            parent = this.#parents.get(root)
        ) {
            root = parent;
        }
        for (let node = key; node !== root;) {
            const parent = this.#parents.get(node) ?? root;
            this.#parents.set(node, root);
            node = parent;
        }
        return root;
    }

    union(left: string, right: string): void {
        const leftRoot = this.find(left);
        const rightRoot = this.find(right);
        if (leftRoot !== rightRoot) this.#parents.set(rightRoot, leftRoot);
    }
}

/**
 * Groups verified copies of the same recording. Copies belong together when
 * federation linked them, a trusted provider mapping links them, or they share
 * a MusicBrainz recording id or an audio hash. Titles and ISRCs are ignored,
 * so live versions and remixes stay apart.
 *
 * Returns the group id of a copy key. An unknown key is its own group.
 */
export function groupRecordings(
    copies: Iterable<RecordingCopy>,
    mappedKeys: Iterable<readonly string[]>,
): (key: string) => string {
    const sets = new DisjointSets();
    const firstByIdentity = new Map<string, string>();
    const joinByIdentity = (identity: string, key: string) => {
        const first = firstByIdentity.get(identity);
        if (first === undefined) firstByIdentity.set(identity, key);
        else sets.union(first, key);
    };
    for (const copy of copies) {
        if (copy.dedupOfKey) sets.union(copy.dedupOfKey, copy.key);
        if (copy.recordingMbid) {
            joinByIdentity(`mbid:${copy.recordingMbid}`, copy.key);
        }
        if (copy.audioHash) joinByIdentity(`hash:${copy.audioHash}`, copy.key);
    }
    for (const [first, ...rest] of mappedKeys) {
        for (const key of rest) sets.union(first, key);
    }
    return (key) => sets.find(key);
}
