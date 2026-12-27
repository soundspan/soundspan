import type { Express } from "express";
import type { SwaggerUiOptions } from "swagger-ui-express";
import swaggerUi from "swagger-ui-express";
import { BRAND_API_DOCS_TITLE } from "../config/brand";
import { swaggerSpec } from "../config/swagger";
import { requireAuth } from "../middleware/auth";
import { apiLimiter } from "../middleware/rateLimiter";

interface DescriptionRequest {
    loadSpec?: boolean;
    url: string;
    headers: Record<string, string>;
}

interface DescriptionResponse {
    status: number;
    statusText: string;
    url: string;
}

// swagger-ui-express sends the source of the two functions below to the browser.
// They can use only their parameters and browser globals, so coverage counters
// must stay out of them.
declare const window: {
    location: { origin: string; href: string };
    localStorage: { getItem(key: string): string | null };
};

/**
 * Add the access token of the web app, which shares this origin, to the request
 * for the description. No other request or address gets the token.
 */
/* istanbul ignore next */
function addWebAppToken(request: DescriptionRequest): DescriptionRequest {
    const url = new URL(request.url, window.location.href);
    if (!request.loadSpec || url.origin !== window.location.origin) {
        return request;
    }
    if (url.pathname !== "/api/docs.json") return request;
    try {
        const token = window.localStorage.getItem("auth_token");
        if (token) request.headers.Authorization = "Bearer " + token;
    } catch {
        // The browser blocks storage. A public description still loads.
    }
    return request;
}

/** Tell a signed-out visitor how to open the description. */
/* istanbul ignore next */
function explainSignIn(response: DescriptionResponse): DescriptionResponse {
    const { pathname } = new URL(response.url, window.location.href);
    if (response.status !== 401 || pathname !== "/api/docs.json") {
        return response;
    }
    response.statusText =
        "Sign in to the web app. Then open this page at the address of the web app, or reload it.";
    return response;
}

const pageOptions: SwaggerUiOptions = {
    // The link to /api/docs.json opens without the token, so hide it as well.
    customCss: ".swagger-ui .topbar, .swagger-ui .info .url { display: none }",
    customSiteTitle: BRAND_API_DOCS_TITLE,
    swaggerUrl: "/api/docs.json",
    swaggerOptions: {
        requestInterceptor: addWebAppToken,
        responseInterceptor: explainSignIn,
    },
};

/**
 * Mount the API documentation. The page and its assets contain no description:
 * the browser loads it from /api/docs.json, so one check protects both.
 */
export function mountApiDocs(
    app: Express,
    { requireSignIn }: { requireSignIn: boolean },
): void {
    app.use(
        "/api/docs",
        apiLimiter,
        swaggerUi.serve,
        swaggerUi.setup(undefined, pageOptions),
    );
    app.get(
        "/api/docs.json",
        apiLimiter,
        ...(requireSignIn ? [requireAuth] : []),
        (_req, res) => {
            // A shared cache must not keep an answer to an API key.
            res.set("Cache-Control", "no-store").json(swaggerSpec);
        },
    );
}
