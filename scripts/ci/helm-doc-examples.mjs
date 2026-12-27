#!/usr/bin/env node

// Render every `helm install` command and every values snippet in the given
// documents, so that a documented install cannot stop working unnoticed.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const HELM_TIMEOUT_MS = 30_000;
const DEPLOYMENT_MODES = ["aio", "individual"];
const CHART_REFERENCES = new Set(["./charts/soundspan", "soundspan/soundspan"]);

/** Return the fenced code blocks of a Markdown document. */
function codeBlocks(markdown) {
    const blocks = [];
    let open;
    for (const [index, line] of markdown.split("\n").entries()) {
        const fence = line.match(/^\s*```(\S*)\s*$/);
        if (!fence) {
            open?.lines.push(line);
        } else if (open) {
            blocks.push({ ...open, text: open.lines.join("\n") });
            open = undefined;
        } else {
            open = { language: fence[1], line: index + 1, lines: [] };
        }
    }
    if (open) throw new Error(`code block at line ${open.line} is not closed`);
    return blocks;
}

/** Turn one documented command into `helm template` arguments. */
function templateArguments(command, chart) {
    if (/["'`$\\|&;<>]/.test(command)) {
        throw new Error("the command uses shell syntax this check cannot read");
    }
    const [, , release, reference, ...options] = command.trim().split(/\s+/);
    if (!CHART_REFERENCES.has(reference)) {
        throw new Error(`unknown chart reference: ${reference}`);
    }
    return ["template", release, chart, ...options];
}

function renderFailure(args, input) {
    const result = spawnSync("helm", args, {
        encoding: "utf8",
        input,
        timeout: HELM_TIMEOUT_MS,
    });
    if (result.error) return result.error.message;
    if (result.status === 0) return undefined;
    const reason = result.signal ?? `status ${result.status}`;
    return `helm ended with ${reason}: ${result.stderr.trim()}`;
}

function installFailures(block, chart) {
    const commands = block.text
        .replace(/\\\n/g, " ")
        .split("\n")
        .filter((line) => /^\s*helm\s+install\s/.test(line));
    const failures = commands
        .map((command) => renderFailure(templateArguments(command, chart)))
        .filter(Boolean);
    return { installs: commands.length, failures };
}

function valuesFailures(block, chart) {
    return DEPLOYMENT_MODES.flatMap((mode) => {
        const args = ["template", "soundspan", chart, "--values", "-"];
        const failure = renderFailure(
            [...args, "--set", `deploymentMode=${mode}`],
            block.text,
        );
        return failure ? [`${mode}: ${failure}`] : [];
    });
}

function checkDocument(file, chart) {
    let installs = 0;
    const failures = [];
    for (const block of codeBlocks(readFileSync(file, "utf8"))) {
        const at = (failure) => `${file}:${block.line}: ${failure}`;
        try {
            if (/^ya?ml$/.test(block.language)) {
                failures.push(...valuesFailures(block, chart).map(at));
                continue;
            }
            const result = installFailures(block, chart);
            installs += result.installs;
            failures.push(...result.failures.map(at));
        } catch (error) {
            failures.push(at(error.message));
        }
    }
    if (installs === 0) failures.push(`${file}: no helm install example found`);
    return failures;
}

const [chart, ...documents] = process.argv.slice(2);
if (documents.length === 0) {
    console.error("usage: helm-doc-examples.mjs <chart> <document>...");
    process.exit(2);
}
const failures = documents.flatMap((file) => checkDocument(file, chart));
for (const failure of failures) console.error(failure);
process.exitCode = failures.length === 0 ? 0 : 1;
