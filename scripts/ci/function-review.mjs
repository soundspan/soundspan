import { createHash } from "node:crypto";

const target = 30;
const limit = 60;

function identity(file, row) {
    return JSON.stringify([file, row.name, row.digest]);
}

function registry(items, fields, key) {
    if (!Array.isArray(items) || items.length > 1000)
        throw new Error("Invalid function review list");
    const records = new Map();
    const required = ["file", "digest", "owner", ...fields];
    for (const row of items) {
        if (
            !row ||
            required.some(
                (field) => typeof row[field] !== "string" || !row[field].trim(),
            ) ||
            !/^[a-f0-9]{64}$/.test(row.digest)
        )
            throw new Error("Incomplete function review entry");
        const id = key(row);
        if (records.has(id)) throw new Error("Duplicate function review entry");
        records.set(id, row);
    }
    return records;
}

/** Validate ownership, evidence and exact source identities before granting any exception. */
export function readReviews(input) {
    if (!input || typeof input !== "object")
        throw new Error("Invalid function reviews");
    const records = {
        exceptions: registry(
            input.exceptions,
            ["name", "invariant", "risk", "proof", "revisit"],
            (row) => identity(row.file, row),
        ),
        generated: registry(
            input.generated,
            ["source", "generator"],
            (row) => row.file,
        ),
    };
    for (const { file } of records.exceptions.values()) {
        if (records.generated.has(file))
            throw new Error("Conflicting function reviews");
    }
    return records;
}

/** Only a documented generator and matching file digest can exempt a whole file. */
export function generatedSource(records, file, text) {
    const item = records.generated.get(file);
    if (!item) return false;
    const actual = createHash("sha256")
        .update(text.replaceAll("\r\n", "\n"))
        .digest("hex");
    if (actual !== item.digest)
        throw new Error("Stale generated file review for " + file);
    return true;
}

function group(rows, key) {
    const groups = new Map();
    for (const row of rows) {
        const id = key(row);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(row);
    }
    return groups;
}

function decision(file, cap, after, available, isTest) {
    if (after.logical > limit) {
        if (isTest) return "review";
        if (cap > limit && after.logical > cap) return "block";
        return available.delete(identity(file, after)) ? "exception" : "block";
    }
    if (after.logical > target) return "review";
    return after.end - after.start + 1 > limit ? "inspect" : "ok";
}

function baseline(rows, count) {
    if (!rows?.length) return {};
    if (rows.length === 1 && count === 1) return { before: rows[0] };
    // Several changed anonymous callbacks can share a label. Refuse growth past the
    // smallest existing oversized implementation, regardless of their ordering.
    const cap = rows.reduce(
        (n, r) => (r.logical > limit ? Math.min(n, r.logical) : n),
        Infinity,
    );
    return { ambiguous: true, cap };
}

/** Keep each review scoped to one oversized implementation, including unchanged code. */
export function validateReviews(file, from, rows, current, previous) {
    const active = new Set(
        rows
            .filter((row) => row.logical > limit)
            .map((row) => identity(file, row)),
    );
    for (const [id, entry] of current.exceptions) {
        if (entry.file === file && !active.has(id))
            throw new Error("Stale function review for " + file);
    }
    for (const entry of previous.exceptions.values()) {
        if (entry.file !== from) continue;
        const id = identity(file, entry);
        if (active.has(id) && !current.exceptions.has(id))
            throw new Error("Missing function review for " + file);
    }
}

/** Match equal bodies first. A moved callback cannot give its allowance to a second copy. */
export function compareFunctions(file, previous, current, records, isTest) {
    const exact = group(previous, (row) => identity(file, row));
    const available = new Set(records.exceptions.keys());
    const changed = current.filter((row) => {
        const id = identity(file, row);
        if (!exact.get(id)?.pop()) return true;
        available.delete(id);
        return false;
    });
    const unmatched = group([...exact.values()].flat(), (row) => row.name);
    const limits = new Map();
    for (const [name, rows] of group(changed, (row) => row.name))
        limits.set(name, baseline(unmatched.get(name), rows.length));
    return changed.map((after) => {
        const prior = limits.get(after.name) ?? {};
        const cap = prior.cap ?? prior.before?.logical;
        return {
            file,
            before: prior.before,
            ambiguous: prior.ambiguous,
            after,
            decision: decision(file, cap, after, available, isTest),
        };
    });
}
