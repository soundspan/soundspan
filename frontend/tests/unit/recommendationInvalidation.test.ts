import assert from "node:assert/strict";
import test from "node:test";
import { refreshAfterDislikeChange } from "../../lib/recommendationInvalidation";

test("a dislike stops old reads, then refreshes every list that depends on it", async () => {
    const steps: string[] = [];
    const record = (step: string) => {
        return async ({ queryKey }: { queryKey: readonly unknown[] }) => {
            steps.push(`${step} ${queryKey.join("/")}`);
        };
    };
    await refreshAfterDislikeChange({
        cancelQueries: record("cancel"),
        invalidateQueries: record("refresh"),
    });
    const lists = [
        "mixes",
        "mix",
        "recommendations/trending",
        "recommendations/for-you",
        "releases/lists",
    ];
    assert.deepEqual(steps, [
        ...lists.map((list) => `cancel ${list}`),
        ...lists.map((list) => `refresh ${list}`),
    ]);
});
