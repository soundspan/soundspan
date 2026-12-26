import { defineConfig } from "@playwright/test";

// Use a dedicated loopback origin. Never reuse a developer session or the predeploy target.
const baseURL = "http://127.0.0.1:41820";

export default defineConfig({
    testDir: "./tests/e2e",
    testMatch: ["**/required/*.journey.ts", "**/playerLayout.spec.ts"],
    forbidOnly: true,
    retries: 0,
    failOnFlakyTests: true,
    workers: 1,
    globalTimeout: 240_000,
    timeout: 30_000,
    expect: { timeout: 8_000 },
    outputDir: "./test-results/required",
    preserveOutput: "never",
    reporter: [["./tests/e2e/required/reporter.ts"]],
    use: {
        baseURL,
        browserName: "chromium",
        serviceWorkers: "block",
        trace: "off",
        screenshot: "off",
        video: "off",
    },
    webServer: {
        command:
            "node node_modules/next/dist/bin/next start -H 127.0.0.1 -p 41820",
        url: baseURL + "/login",
        env: {
            NODE_ENV: "production",
            NEXT_TELEMETRY_DISABLED: "1",
            BACKEND_URL: "http://127.0.0.1:1",
            CSP_ENFORCE: "true",
        },
        reuseExistingServer: false,
        gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
        timeout: 45_000,
    },
});
