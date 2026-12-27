/**
 * Read links and heading anchors from Markdown. This module has no file access.
 * It covers the syntax that GitHub renders and that this repository uses.
 */

const FENCE = /^(?:\s|>)*(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const REFERENCE = /^ {0,3}\[[^\]]+\]:\s*(<[^>\n]*>|\S+)/gm;
const HTML_LINK = /\b(?:href|src)=("[^"\n]*"|'[^'\n]*')/g;
const HTML_ANCHOR = /<[a-z][^<>]*\s(?:id|name)=["']([^"']+)["']/gi;
// The opening run of backticks ends at the closing run of the same length.
const INLINE_CODE = /(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/g;
// The target can hold one level of parentheses. A title after it is ignored.
const INLINE_LINK =
    /\]\([ \t]{0,9}\n?(<[^>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s{1,9}["'][^"'\n]*["'])?\s{0,9}\)/g;

/** Separate fenced code from the other lines. Both keep the line numbers. */
function splitFences(source) {
    const prose = [];
    const fenced = [];
    let fence = null;
    for (const line of source.split("\n")) {
        const marker = FENCE.exec(line)?.[1];
        const closes =
            fence !== null &&
            marker?.[0] === fence[0] &&
            marker.length >= fence.length &&
            /^[\s>]*[`~]+\s*$/.test(line);
        const isText = fence === null && marker === undefined;
        prose.push(isText ? line : "");
        fenced.push(isText || marker !== undefined ? "" : line);
        if (closes) fence = null;
        else fence ??= marker ?? null;
    }
    return { prose: prose.join("\n"), fenced };
}

/** Blank out fenced code and comments. */
export function withoutBlocks(source) {
    return splitFences(source).prose.replace(/<!--[\s\S]*?-->/g, (text) =>
        text.replace(/[^\n]/g, ""),
    );
}

/** List inline code and the lines of fenced code with their line numbers. */
export function markdownCode(source) {
    const { fenced } = splitFences(source);
    const prose = withoutBlocks(source).split("\n");
    return prose.flatMap((text, place) => [
        ...[...text.matchAll(INLINE_CODE)].map((match) => ({
            code: match[2],
            line: place + 1,
        })),
        ...(fenced[place] ? [{ code: fenced[place], line: place + 1 }] : []),
    ]);
}

/** Blank out inline code, so that a link inside it is not a link. */
function withoutInlineCode(text) {
    return text.replace(INLINE_CODE, (code) => "`".repeat(code.length));
}

function lineAt(text, index) {
    return text.slice(0, index).split("\n").length;
}

/** List every link target with its line number. */
export function markdownLinks(source) {
    const text = withoutInlineCode(withoutBlocks(source));
    return [INLINE_LINK, REFERENCE, HTML_LINK]
        .flatMap((pattern) => [...text.matchAll(pattern)])
        .map((match) => ({
            target: match[1].replace(/^[<"']|[>"']$/g, ""),
            line: lineAt(text, match.index),
        }))
        .sort((left, right) => left.line - right.line);
}

function withoutTags(text) {
    return text.split(/<\/?[a-z][^<>]*>/i).join("");
}

/** Make the anchor that GitHub makes for one heading text. */
export function headingSlug(heading) {
    const visible = heading
        .split(INLINE_CODE)
        // Every third part is the text inside inline code. GitHub keeps its tags.
        .map((part, position) =>
            position % 3 === 2 ? part : withoutTags(part),
        )
        .join("");
    return visible
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(?<![\p{L}\p{N}_])_([^_]+)_(?![\p{L}\p{N}_])/gu, "$1")
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
        .replace(/ /g, "-");
}

/** Collect the anchors of a document. A repeated heading gets a number. */
export function markdownAnchors(source) {
    const text = withoutBlocks(source);
    const anchors = new Set(
        [...withoutInlineCode(text).matchAll(HTML_ANCHOR)].map(
            (match) => match[1],
        ),
    );
    const used = new Map();
    for (const line of text.split("\n")) {
        const heading = HEADING.exec(line)?.[2];
        if (heading === undefined) continue;
        const slug = headingSlug(heading);
        let anchor = slug;
        while (used.has(anchor)) {
            used.set(slug, used.get(slug) + 1);
            anchor = `${slug}-${used.get(slug)}`;
        }
        used.set(anchor, 0);
        anchors.add(anchor);
    }
    return anchors;
}
