import assert from "node:assert/strict";
import { test } from "node:test";

import { applyBaseline, findDocumentationProblems } from "../check-docs.mjs";
import {
    headingSlug,
    markdownAnchors,
    markdownLinks,
} from "../docs-markdown.mjs";

const FEATURE = {
    id: "library",
    frontend: { feature_dirs: ["library"], routes: ["/", "/album/[id]"] },
    backend: { routes: ["albums.ts"], services: ["taste/"] },
    tests: { backend_route: ["albums.test.ts"] },
};

function featureIndex(feature, folders = ["library"]) {
    return JSON.stringify({
        coverage: { frontend_feature_dirs: folders },
        features: [feature],
    });
}

const VALID_DOCS = Object.freeze({
    "README.md":
        "# Product\n\n[Guide](docs/GUIDE.md#set-up) [Docs](docs/) [Web](https://example.org/x#y)\n",
    "docs/GUIDE.md":
        "# Guide\n\n## Set up\n\n[Top](#guide) [Home](../README.md)\n",
    "docs/README.md":
        "| Document | Status |\n| --- | --- |\n| [`designs/a.md`](designs/a.md) | Shipped (partial) | A |\n",
    "docs/designs/a.md": "# A\n\nStatus: shipped (partial: no B).\n",
    "docs/FEATURE_INDEX.json": featureIndex(FEATURE),
    "docs/TEST_MATRIX.md":
        "| Albums | `albums.test.ts`, `album*.test.ts` | `albums.ts` |\n\nRun `npm test -- albums.test.ts`.\n",
});

const SOURCES = [
    "backend/src/routes/albums.ts",
    "backend/src/routes/__tests__/albums.test.ts",
    "backend/src/services/taste/index.ts",
    "frontend/app/page.tsx",
    "frontend/app/album/[id]/page.tsx",
    "frontend/features/library/types.ts",
];

/** Check the valid documents with some of them replaced. */
function check(changes = {}) {
    const docs = { ...VALID_DOCS, ...changes };
    return findDocumentationProblems(
        [...Object.keys(docs), ...SOURCES],
        (file) => docs[file],
    ).map(({ file, line, name }) => [file, line, name]);
}

test("accepts documentation that matches the tree", () => {
    assert.deepEqual(check(), []);
});

test("rejects links to missing files and headings", () => {
    const guide =
        "# Guide\n\n[A](GONE.md)\n[B](#guide#gone)\n[C](../README.md#gone)\n";
    assert.deepEqual(
        check({ "docs/GUIDE.md": guide, "README.md": "# Product\n" }),
        [
            ["docs/GUIDE.md", 3, "GONE.md"],
            ["docs/GUIDE.md", 4, "#guide#gone"],
            ["docs/GUIDE.md", 5, "../README.md#gone"],
        ],
    );
});

test("reads the path of a link without its query and percent codes", () => {
    const guide =
        "# Guide\n\n[A](README.md?plain=1) [B](%47UIDE.md)\n[C](x%ZZ.md)\n[D](GONE.md)\n";
    assert.deepEqual(check({ "docs/GUIDE.md": guide, "README.md": "" }), [
        ["docs/GUIDE.md", 4, "x%ZZ.md"],
        ["docs/GUIDE.md", 5, "GONE.md"],
    ]);
});

test("checks links but not names in historical files", () => {
    const text = "Run `gone.test.ts`. See [this](gone.md).\n";
    assert.deepEqual(check({ "CHANGELOG.md": text }), [
        ["CHANGELOG.md", 1, "gone.md"],
    ]);
});

test("rejects missing names in the feature index", () => {
    const feature = {
        id: "library",
        frontend: { feature_dirs: ["gone"], routes: ["/gone"] },
        backend: { routes: ["gone.ts"], services: ["gone/"], jobs: ["x.ts"] },
        tests: {
            backend_route: ["gone.test.ts", "albums.ts"],
            frontend: ["albums.test.ts"],
        },
    };
    const names = check({
        "docs/FEATURE_INDEX.json": featureIndex(feature, ["other"]),
    }).map(([, , name]) => name);
    assert.deepEqual(names, [
        "other",
        "library: frontend.feature_dirs: gone",
        "library: frontend.routes: /gone",
        "library: backend.routes: gone.ts",
        "library: backend.services: gone/",
        "library: backend.jobs",
        "library: tests.backend_route: gone.test.ts",
        "library: tests.backend_route: albums.ts",
        "library: tests.frontend: albums.test.ts",
    ]);
});

test("rejects missing files, globs and command arguments in file lists", () => {
    const text =
        "| A | `gone.test.ts` | `gone.ts` |\n`npm test -- lost*.test.ts`\n";
    for (const file of [
        "docs/TEST_MATRIX.md",
        "frontend/features/library/README.md",
    ])
        assert.deepEqual(check({ [file]: text }), [
            [file, 1, "gone.test.ts"],
            [file, 1, "gone.ts"],
            [file, 2, "lost*.test.ts"],
        ]);
});

test("resolves names in a feature README from its own folder", () => {
    const file = "frontend/features/library/README.md";
    const text = "`types.ts` `albums.ts`\n";
    assert.deepEqual(check({ [file]: text }), [[file, 1, "albums.ts"]]);
    assert.deepEqual(
        check({ [file]: `${text}In \`backend/src/routes/\`.\n` }),
        [],
    );
});

test("reads commands in fenced code and in parentheses", () => {
    const file = "frontend/features/library/README.md";
    const text =
        "`frontend/app/**/page.tsx` `(cd frontend && node --config=a.test.ts)`\n\n```bash\nnode b.test.ts\n```\n";
    assert.deepEqual(check({ [file]: text }), [
        [file, 1, "a.test.ts"],
        [file, 4, "b.test.ts"],
    ]);
});

test("does not accept a file from the wrong folder", () => {
    const matrix = "docs/TEST_MATRIX.md";
    const readme = "frontend/features/library/README.md";
    const names = check({
        [matrix]:
            "`routes/**/albums.test.ts` `index.ts` `ind*.ts` `taste/` `features/*.ts`\n",
        [readme]: "`routes/*.ts` `backend/**/page.tsx`\n",
    });
    assert.deepEqual(names, [
        [matrix, 1, "index.ts"],
        [matrix, 1, "ind*.ts"],
        [matrix, 1, "taste/"],
        [matrix, 1, "features/*.ts"],
        [readme, 1, "routes/*.ts"],
        [readme, 1, "backend/**/page.tsx"],
    ]);
});

test("matches a glob with many wildcards in linear time", () => {
    const glob = `${"*a".repeat(40)}*gone.test.ts`;
    const long = `backend/src/routes/__tests__/${"a".repeat(200)}.test.ts`;
    assert.deepEqual(
        check({ "docs/TEST_MATRIX.md": `\`${glob}\`\n`, [long]: "" }),
        [["docs/TEST_MATRIX.md", 1, glob]],
    );
});

test("rejects a partial status without the missing part and a second row", () => {
    const row = '| [A](./designs/a.md "Title") | Shipped (partial) |\n';
    assert.deepEqual(check({ "docs/README.md": row }), []);
    assert.deepEqual(check({ "docs/README.md": `<!--\n${row}-->\n` }), [
        ["docs/README.md", undefined, "docs/designs/a.md"],
    ]);
    assert.deepEqual(
        check({ "docs/README.md": `| [A](designs/a.md) | Shipped |\n${row}` }),
        [["docs/README.md", undefined, "docs/designs/a.md"]],
    );
    for (const status of [
        "shipped (partial)",
        "shipped (partial: no B",
        "shipped-ish",
    ])
        assert.deepEqual(
            check({ "docs/designs/a.md": `Status: ${status}\n` }),
            [["docs/designs/a.md", undefined, "Status:"]],
        );
});

test("rejects a different, missing or unlisted design status", () => {
    const files = [
        ["docs/designs/a.md", "# A\n\nStatus: **shipped**.\n"],
        ["docs/designs/b.md", "# B\n"],
        ["docs/designs/c.md", "# C\n\nStatus: design phase.\n"],
    ];
    assert.deepEqual(check(Object.fromEntries(files)), [
        ["docs/README.md", undefined, "docs/designs/a.md"],
        ["docs/designs/b.md", undefined, "Status:"],
        ["docs/README.md", undefined, "docs/designs/c.md"],
    ]);
});

test("ignores links in code and comments", () => {
    const source =
        '`[a](x.md)`\n\n````md\n```\n[b](x.md)\n```\n````\n\n<!-- [c](x.md) -->\n[`d`](<y z.md> "title")\n';
    assert.deepEqual(markdownLinks(source), [{ target: "y z.md", line: 10 }]);
});

test("reads reference links, HTML links and brackets in a target", () => {
    const source =
        '[a]: one.md\n[b]: <a b.md>\n<img src="two.png"><img src=\'2.png\'><img src="Josh\'s.png">\n[c](app/(x)/[id]/three.ts)\n';
    assert.deepEqual(
        markdownLinks(source).map((link) => link.target),
        [
            "one.md",
            "a b.md",
            "two.png",
            "2.png",
            "Josh's.png",
            "app/(x)/[id]/three.ts",
        ],
    );
});

test("makes the anchors that GitHub makes", () => {
    assert.equal(
        headingSlug("Set up `DB_URL` & [docs](x.md)!"),
        "set-up-db_url--docs",
    );
    assert.equal(
        headingSlug("Native `<audio>` <b>mode</b>"),
        "native-audio-mode",
    );
    assert.deepEqual(
        [...markdownAnchors("# Same\n# Same-1\n# Same\n")],
        ["same", "same-1", "same-2"],
    );
    assert.equal(headingSlug("_Set up_ the `DB_URL`"), "set-up-the-db_url");
    assert.equal(markdownAnchors('`<a id="gone"></a>`\n').size, 0);
    assert.deepEqual(
        [
            ...markdownAnchors(
                '<a id="f1"></a>\n# Same\n## Same\n```\n# No\n```\n',
            ),
        ],
        ["f1", "same", "same-1"],
    );
});

test("reports new problems and finished baseline entries", () => {
    const known = { file: "a.md", name: "x.md", reason: "owned elsewhere" };
    const fresh = { file: "a.md", name: "y.md", problem: "is missing" };
    assert.deepEqual(applyBaseline([fresh, { ...known }], [known]), {
        fresh: [fresh],
        stale: [],
    });
    assert.deepEqual(applyBaseline([], [known]), {
        fresh: [],
        stale: [known],
    });
    assert.throws(
        () => applyBaseline([], [{ file: "a.md", name: "x.md" }]),
        /needs a reason/,
    );
});
