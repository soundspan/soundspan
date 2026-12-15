import { test, type Page } from "@playwright/test";

/** Keep browser fixtures on the configured frontend origin and offline from realtime services. */
export async function isolateBrowser(page: Page) {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Browser fixtures require a base URL");
    const origin = new URL(base).origin;
    await page
        .context()
        .route("**/*", (route) =>
            new URL(route.request().url()).origin === origin
                ? route.fallback()
                : route.abort(),
        );
    await page.context().routeWebSocket("**/*", (socket) => socket.close());
}
