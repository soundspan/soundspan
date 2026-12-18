/**
 * Guard cookie writes per the OWASP Cross-Site Request Forgery Prevention
 * Cheat Sheet, "How to treat Fetch Metadata headers on the server-side".
 * Plain HTTP LAN clients may omit Fetch Metadata. Require a matching
 * Origin host (including port) in that case.
 */
export function allowsQueueDashboardRequest(
    source: "header" | "cookie",
    method: string,
    site: string | undefined,
    origin: string | undefined,
    host: string | undefined,
): boolean {
    if (source === "header" || ["GET", "HEAD", "OPTIONS"].includes(method)) {
        return true;
    }
    if (site !== undefined) return site.trim().toLowerCase() === "same-origin";
    if (!origin || !host) return false;
    try {
        return new URL(origin).host === host;
    } catch {
        return false;
    }
}
