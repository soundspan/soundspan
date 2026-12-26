const CSP_REPORT_ONLY_HEADER = "Content-Security-Policy-Report-Only";
const CSP_ENFORCING_HEADER = "Content-Security-Policy";
const CSP_REPORTING_GROUP = "csp-endpoint";
const DEEZER_MEDIA_SOURCE = "https://*.dzcdn.net";
const UNSAFE_REPORT_URI_CHARACTERS = /[\s;",\\]/u;

function getReportUri(value: string | undefined): string | null {
    const candidate = value?.trim();
    if (!candidate || UNSAFE_REPORT_URI_CHARACTERS.test(candidate)) {
        return null;
    }
    if (candidate.startsWith("/")) {
        return candidate.startsWith("//") ? null : candidate;
    }

    try {
        const parsed = new URL(candidate);
        return parsed.protocol === "https:" &&
            !parsed.username &&
            !parsed.password &&
            !parsed.hash
            ? candidate
            : null;
    } catch {
        return null;
    }
}

function buildContentSecurityPolicy(nonce: string): {
    policy: string;
    reportUri: string | null;
} {
    const developmentEval =
        process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
    const directives = [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${developmentEval}`,
        // Deliberate compromise: Next.js and the styling pipeline inject
        // inline style attributes/tags that cannot carry nonces, so styles
        // allow 'unsafe-inline'. Script injection stays fully nonce-gated
        // above, which is where the XSS risk actually lives; revisit only
        // if the framework gains nonce-able style emission.
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        // Deezer serves its 30-second previews to the browser directly.
        `media-src 'self' blob: ${DEEZER_MEDIA_SOURCE}`,
        "connect-src 'self' ws: wss:",
        "worker-src 'self' blob:",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ];
    const reportUri = getReportUri(process.env.CSP_REPORT_URI);
    if (reportUri) {
        directives.push(
            `report-uri ${reportUri}`,
            `report-to ${CSP_REPORTING_GROUP}`,
        );
    }
    return { policy: directives.join("; "), reportUri };
}

/** Create the headers for one request and its matching response. */
export function addContentSecurityPolicy(request: Request): {
    requestHeaders: Headers;
    headerName: string;
    policy: string;
    reportUri: string | null;
} {
    const nonce = crypto.randomUUID();
    const { policy, reportUri } = buildContentSecurityPolicy(nonce);
    const headerName =
        process.env.CSP_ENFORCE === "true"
            ? CSP_ENFORCING_HEADER
            : CSP_REPORT_ONLY_HEADER;
    const requestHeaders = new Headers(request.headers);

    // Next reads the request CSP and propagates its nonce to rendered scripts.
    requestHeaders.set(headerName, policy);
    requestHeaders.set("x-nonce", nonce);
    return { requestHeaders, headerName, policy, reportUri };
}

/** Apply the request's nonce policy without replacing the other CSP mode. */
export function setContentSecurityPolicyHeaders<T extends Response>(
    response: T,
    csp: ReturnType<typeof addContentSecurityPolicy>,
): T {
    response.headers.set(csp.headerName, csp.policy);
    if (csp.reportUri) {
        response.headers.set(
            "Reporting-Endpoints",
            `${CSP_REPORTING_GROUP}="${csp.reportUri}"`,
        );
    }
    return response;
}
