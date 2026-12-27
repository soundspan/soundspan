import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const checker = path.resolve(import.meta.dirname, "../helm-doc-examples.mjs");

// Records its arguments and rejects values that contain "broken".
const FAKE_HELM = `#!/usr/bin/env bash
input=""
[[ "$*" == *"--values -"* ]] && input="$(cat)"
echo "$*" >> "$(dirname "$0")/calls.log"
[[ "$*" == *silent* ]] && exit 3
if [[ "$* $input" == *broken* ]]; then
    echo "chart says no" >&2
    exit 1
fi
`;

const INSTALL = `\`\`\`bash
helm repo update
helm install soundspan ./charts/soundspan \\
  --set deploymentMode=individual \\
  --set ingress.hosts[0].host=soundspan.example.com
\`\`\`
`;

function check(t, markdown) {
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "soundspan-helm-doc-test-"),
    );
    t.after(() => fs.rmSync(directory, { recursive: true }));
    fs.writeFileSync(path.join(directory, "helm"), FAKE_HELM, { mode: 0o700 });
    const document = path.join(directory, "README.md");
    fs.writeFileSync(document, markdown);
    const result = spawnSync(process.execPath, [checker, "chart", document], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
    });
    const log = path.join(directory, "calls.log");
    const calls = fs.existsSync(log)
        ? fs.readFileSync(log, "utf8").trim().split("\n")
        : [];
    return { ...result, calls };
}

test("renders each documented install with its options", (t) => {
    const result = check(t, INSTALL);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [
        "template soundspan chart --set deploymentMode=individual --set ingress.hosts[0].host=soundspan.example.com",
    ]);
});

test("renders each values snippet in both deployment modes", (t) => {
    const result = check(
        t,
        `${INSTALL}\n\`\`\`yaml\nbackend:\n  replicas: 2\n\`\`\`\n`,
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.slice(1), [
        "template soundspan chart --values - --set deploymentMode=aio",
        "template soundspan chart --values - --set deploymentMode=individual",
    ]);
});

test("reports the position and reason of an install that does not render", (t) => {
    const result = check(
        t,
        `# Title\n\n${INSTALL.replace("individual", "broken")}`,
    );

    assert.equal(result.status, 1);
    assert.match(
        result.stderr,
        /README\.md:3: helm ended with status 1: chart says no/,
    );
});

test("finds an install in every kind of shell block", (t) => {
    const other = INSTALL.replace("helm install", "helm  install").replace(
        "individual",
        "broken",
    );
    for (const language of ["", "sh", "shell"]) {
        const result = check(
            t,
            `${INSTALL}\n${other.replace("bash", language)}`,
        );

        assert.equal(result.status, 1, `block language: "${language}"`);
    }
});

test("reports a failed render without any error output", (t) => {
    const result = check(t, INSTALL.replace("individual", "silent"));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /README\.md:1: helm ended with status 3/);
});

test("reports a values snippet that does not render", (t) => {
    const result = check(t, `${INSTALL}\n\`\`\`yaml\nbroken: true\n\`\`\`\n`);

    assert.equal(result.status, 1);
    assert.match(
        result.stderr,
        /individual: helm ended with status 1: chart says no/,
    );
});

test("rejects a document without an install example", (t) => {
    const result = check(t, "```bash\nhelm repo update\n```\n");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /no helm install example found/);
});

test("rejects shell syntax that it cannot reproduce", (t) => {
    const result = check(t, INSTALL.replace("individual", '"$MODE"'));

    assert.equal(result.status, 1);
    assert.match(result.stderr, /shell syntax/);
    assert.deepEqual(result.calls, []);
});
