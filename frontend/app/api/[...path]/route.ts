import { proxyRequest } from "../../../lib/apiProxy";
import {
    addContentSecurityPolicy,
    setContentSecurityPolicyHeaders,
} from "../../../lib/contentSecurityPolicy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteParams = { params: Promise<{ path: string[] }> };

// This route backs same-origin API mode. Direct mode bypasses it via absolute backend URLs.
// In production server.js proxies /api straight to the backend, so this handler is a fallback.

/**
 * Build the backend target path, preserving trailing slashes from the
 * original request URL. Next.js strips trailing slashes from catch-all
 * params, but swagger-ui needs /api/docs/ (with slash) to resolve its
 * relative asset URLs correctly.
 */
function buildTargetPath(request: Request, path: string[]): string {
    const base = `api/${path.join("/")}`;
    const url = new URL(request.url);
    if (url.pathname.endsWith("/") && !base.endsWith("/")) {
        return `${base}/`;
    }
    return base;
}

async function forward(request: Request, { params }: RouteParams) {
    const { path } = await params;
    const csp = addContentSecurityPolicy(request);
    const response = await proxyRequest(
        request,
        buildTargetPath(request, path),
        request.method,
        csp.requestHeaders,
    );
    return setContentSecurityPolicyHeaders(response, csp);
}

/** Forward same-origin API requests without buffering uploads in Next Proxy. */
export {
    forward as GET,
    forward as POST,
    forward as PUT,
    forward as PATCH,
    forward as DELETE,
};
