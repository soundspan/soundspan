import { mkdir, writeFile } from "node:fs/promises";
import { relative, join, sep } from "node:path";
import type {
    FullConfig,
    FullResult,
    Reporter,
    Suite,
} from "@playwright/test/reporter";
import { assessJourneys } from "./assessment";

/** Gate a first-attempt Chromium run and publish only its fixed-label summary. */
export default class RequiredJourneyReporter implements Reporter {
    private suite?: Suite;

    private testDir = "";

    onBegin(config: FullConfig, suite: Suite): void {
        this.testDir = config.rootDir;
        this.suite = suite;
    }

    async onEnd(result: FullResult): Promise<{ status: FullResult["status"] }> {
        try {
            const tests = this.suite?.allTests() ?? [];
            const report = assessJourneys(
                tests.map((test) => ({
                    file: relative(this.testDir, test.location.file)
                        .split(sep)
                        .join("/"),
                    title: test.title,
                    expectedStatus: test.expectedStatus,
                    results: test.results.map((result) => ({
                        status: result.status,
                        retry: result.retry,
                        duration: result.duration,
                        errorLine: result.errors.find(
                            ({ location }) =>
                                location?.file === test.location.file,
                        )?.location?.line,
                    })),
                })),
            );
            const status =
                result.status === "passed" && !report.passed
                    ? "failed"
                    : result.status;
            const text = report.markdown + "\nBrowser run " + status + ".\n";
            process.stdout.write(text);
            const directory = join(process.cwd(), "test-results", "required");
            await mkdir(directory, { recursive: true });
            await writeFile(join(directory, "summary.md"), text);
            return { status };
        } catch {
            process.stderr.write(
                "Required journey results could not be verified.\n",
            );
            return { status: "failed" };
        }
    }
}
