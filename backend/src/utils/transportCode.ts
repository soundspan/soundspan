/** Extract a transport code without copying provider text or response data. */
export function transportCode(error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error))
        return undefined;
    const code = error.code;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)
        ? code
        : undefined;
}
