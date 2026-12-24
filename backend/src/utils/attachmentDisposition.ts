const MAX_NAME_LENGTH = 120;

function safeFileName(title: string): string {
    return (
        title
            .slice(0, MAX_NAME_LENGTH)
            // Includes unpaired surrogates, which cannot be percent-encoded.
            .replace(/[\p{Cc}\p{Cs}\u2028\u2029]+/gu, " ")
            .replace(/[/\\:*?"<>|%]/g, "_")
            .replace(/\s+/g, " ")
            .replace(/^[\s.]+|[\s.]+$/g, "")
    );
}

function encodeExtendedValue(value: string): string {
    return encodeURIComponent(value).replace(
        /['()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

/** Build an RFC 6266 attachment header from untrusted title text. */
export function attachmentDisposition(
    title: string,
    suffix: string,
    fallback: string,
): string {
    const name = `${safeFileName(title) || fallback}.${suffix}`;
    const ascii = name.replace(/[^\x20-\x7e]/gu, "_");
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeExtendedValue(name)}`;
}
