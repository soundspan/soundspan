import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
    addContentSecurityPolicy,
    setContentSecurityPolicyHeaders,
} from "./lib/contentSecurityPolicy";

/**
 * Adds the per-request document CSP and restores non-API slash removal.
 *
 * We set `skipTrailingSlashRedirect: true` in next.config.ts to prevent a
 * redirect loop between express.static (301 /api/docs → /api/docs/) and
 * Next.js (308 /api/docs/ → /api/docs). This proxy restores the
 * original behavior for every route outside /api/.
 */
export function proxy(request: NextRequest) {
    const { pathname } = request.nextUrl;
    const csp = addContentSecurityPolicy(request);

    // Allow trailing slashes on /api/ routes (swagger-ui needs them)
    if (pathname.startsWith("/api/")) {
        return setContentSecurityPolicyHeaders(
            NextResponse.next({ request: { headers: csp.requestHeaders } }),
            csp,
        );
    }

    // For non-API routes, enforce no trailing slash (matches default Next.js behavior)
    if (pathname !== "/" && pathname.endsWith("/")) {
        const stripped = new URL(request.url);
        stripped.pathname = pathname.slice(0, -1);
        return setContentSecurityPolicyHeaders(
            NextResponse.redirect(stripped, 308),
            csp,
        );
    }

    return setContentSecurityPolicyHeaders(
        NextResponse.next({ request: { headers: csp.requestHeaders } }),
        csp,
    );
}

export const config = {
    // Next buffers request bodies before continuing from Proxy. The API
    // handler applies the same policy itself so uploads stream directly.
    matcher: ["/((?!api/[^/]|_next/static|_next/image|favicon.ico|assets/).*)"],
};
