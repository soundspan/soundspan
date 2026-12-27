import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { format } from "util";

const ROLLOUT_CHECK_PATH = path.resolve(
    __dirname,
    "../../../../scripts/k8s-rollout-slo-check.sh",
);

// Healthy workloads with one replica and one pod per component. Pod logs come
// from <component>.log next to this command.
const FAKE_KUBECTL = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
    *" logs pod/"*)
        args="$*"
        pod="\${args#* logs pod/}"
        cat "$(dirname "$0")/\${pod%% *}.log"
        ;;
    *"component="*" -o name")
        args="$*"
        component="\${args#*component=}"
        echo "pod/\${component%% *}"
        ;;
    *" -o jsonpath="*) printf 1 ;;
esac
`;

type Reply = "OK" | null;

/** Run real claims against the given Redis replies and return the log output. */
async function schedulerLog(replies: Reply[]): Promise<string> {
    const set = jest.fn();
    replies.forEach((reply) => set.mockResolvedValueOnce(reply));
    jest.doMock("../ioredis", () => ({ createIORedisClient: () => ({ set }) }));
    jest.doMock("../../config", () => ({
        config: {
            underJest: true,
            workers: { schedulerClaimSkipWarnThreshold: 3 },
        },
    }));
    const lines: string[] = [];
    for (const method of ["debug", "info", "warn", "error"] as const) {
        jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            lines.push(format(...args));
        });
    }
    const { acquireSchedulerClaim } = await import("../schedulerClaim");
    for (const _reply of replies) {
        await acquireSchedulerClaim("testscheduler", 30_000, "test cycle");
    }
    return `${lines.join("\n")}\n`;
}

describe("rollout check for scheduler claims", () => {
    const configuredLogLevel = process.env.LOG_LEVEL;
    let directory: string;

    beforeEach(() => {
        process.env.LOG_LEVEL = "debug";
        directory = mkdtempSync(path.join(tmpdir(), "soundspan-rollout-"));
        writeFileSync(path.join(directory, "kubectl"), FAKE_KUBECTL, {
            mode: 0o700,
        });
    });

    afterEach(() => {
        if (configuredLogLevel === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = configuredLogLevel;
        rmSync(directory, { recursive: true, force: true });
        jest.restoreAllMocks();
        jest.resetModules();
    });

    function runRolloutCheck(logs: { backend?: string; worker?: string }) {
        writeFileSync(path.join(directory, "backend.log"), logs.backend ?? "");
        writeFileSync(
            path.join(directory, "backend-worker.log"),
            logs.worker ?? "",
        );
        return spawnSync("bash", [ROLLOUT_CHECK_PATH], {
            env: {
                ...process.env,
                PATH: `${directory}:${process.env.PATH ?? ""}`,
            },
            encoding: "utf8",
            timeout: 10_000,
        });
    }

    it.each(["backend", "worker"] as const)(
        "fails when the %s logs a claim that was skipped too often",
        async (component) => {
            const log = await schedulerLog([null, null, null]);

            const result = runRolloutCheck({ [component]: log });

            expect(result.stdout).toContain(
                `${component} scheduler SLO warnings detected`,
            );
            expect(result.status).toBe(1);
        },
    );

    it("passes when skipped claims stay below the warning threshold", async () => {
        // 27 events also produce the periodic counter line, which has "skipped=".
        const replies = Array.from({ length: 9 }, (): Reply[] => [
            null,
            null,
            "OK",
        ]).flat();
        const log = await schedulerLog(replies);
        expect(log).toMatch(/skipped=\d+/);

        const result = runRolloutCheck({ backend: log, worker: log });

        expect(result.stdout).toContain("PASS");
        expect(result.status).toBe(0);
    });
});
