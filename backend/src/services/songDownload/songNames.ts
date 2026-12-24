import { normalizeForExactKey } from "../../utils/artistNormalization";

const PLACEHOLDERS = new Set([
    "unknown",
    "unknown artist",
    "unknown track",
    "unknown album",
]);

/** Drop blank names and the placeholders that remote track rows start with. */
export function knownName(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const name = value.trim();
    return name && !PLACEHOLDERS.has(name.toLowerCase()) ? name : undefined;
}

/**
 * Compare two names in full. Case, accents, spacing and punctuation may differ,
 * but a suffix such as "Live" or "Remastered" may not. Letters of every script
 * count. Names without any letter or digit never match.
 */
export function isSameName(first: string, second: string): boolean {
    const key = normalizeForExactKey(first);
    return key !== "" && key === normalizeForExactKey(second);
}
