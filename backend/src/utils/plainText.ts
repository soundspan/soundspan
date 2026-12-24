const NAMED_ENTITIES: Readonly<Record<string, string>> = {
    amp: "&",
    apos: "'",
    gt: ">",
    hellip: "…",
    ldquo: "“",
    lsquo: "‘",
    lt: "<",
    mdash: "—",
    nbsp: " ",
    ndash: "–",
    quot: '"',
    rdquo: "”",
    rsquo: "’",
};

function decodeCodePoint(digits: string, radix: number): string {
    const code = Number.parseInt(digits, radix);
    const valid = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : "";
}

function decodeEntities(value: string): string {
    return value.replace(
        /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,6}));/gi,
        (match, hex?: string, decimal?: string, name?: string) => {
            if (hex) return decodeCodePoint(hex, 16);
            if (decimal) return decodeCodePoint(decimal, 10);
            return NAMED_ENTITIES[name?.toLowerCase() ?? ""] ?? match;
        },
    );
}

/** Reduce feed HTML to one bounded line of text. The result is text, not safe HTML. */
export function htmlToPlainText(value: string, maxLength: number): string {
    return (
        decodeEntities(value.replace(/<[^<>]*>/g, " "))
            // XML 1.0 forbids most control characters, even when escaped.
            .replace(/[\s\u0000-\u001f\u007f-\u009f\ufffe\uffff]+/g, " ")
            .trim()
            .slice(0, maxLength)
            // Drop half of a surrogate pair split by the cap.
            .replace(/[\ud800-\udbff]$/, "")
            .trimEnd()
    );
}
