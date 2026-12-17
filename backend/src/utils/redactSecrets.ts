/** Remove URL and credential material before logging or persisting a diagnostic. */
export function redactSecrets(raw: string): string {
    return raw
        .replace(
            /(?<![\w+.-])[a-z][\w+.-]*:\/\/\S+(?<![`'"\])}>.,;:!?])/gi,
            "[url redacted]",
        )
        .replace(
            /\bAuthorization\s*:\s*(?:Basic|Bearer)\s+[^\s,;]+/gi,
            "Authorization: [redacted]",
        )
        .replace(/\bx-api-key\s*:\s*[^\s,;]+/gi, "x-api-key: [redacted]")
        .replace(
            /\b(?:cookie|authorization(?!\s*:\s*\[redacted\]))["']?\s*[:=][\s\S]*/gi,
            "[redacted]",
        )
        .replace(/(?:^|\s)[^\s:@]+:[^\s@]+@[^\s]+/g, " [credential redacted]")
        .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
        .replace(
            /\b(api[_-]?key|[\w]*token|access-token|refresh-token|device[_-]?code|client[_-]?secret|x-api-key|pass|pwd|passwd|password|credential|secret)\b["']?\s*[=:]\s*(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s&,;]+)/gi,
            "$1=[redacted]",
        )
        .replace(/\b([a-z][\w.-]{1,30})=([^\s&,;]{20,})/gi, "$1=[redacted]")
        .replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[redacted]")
        .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[email]")
        .replace(/\b[0-9a-f]{64}\b/gi, "[credential redacted]")
        .replace(/[\r\n\t]+/g, " ")
        .trim();
}
