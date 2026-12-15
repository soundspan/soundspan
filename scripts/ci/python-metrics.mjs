import { spawnSync } from "node:child_process";
import { join } from "node:path";

const script = join(import.meta.dirname, "function_metrics.py");

/** Parse a bounded Python source in an isolated interpreter with no site startup hooks. */
export function measurePython(file, text) {
    const result = spawnSync("python3", ["-I", "-S", script], {
        input: text,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 5000,
        killSignal: "SIGKILL",
    });
    if (result.error || result.status !== 0) {
        const reason =
            result.error?.code ??
            result.signal ??
            "invalid Python or size limit";
        throw new Error(`Cannot parse ${file} (${reason})`);
    }
    return JSON.parse(result.stdout);
}
