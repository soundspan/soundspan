import assert from "node:assert/strict";
import test from "node:test";
import { invalidateAfterDislikeChange } from "../../lib/recommendationInvalidation";

test("a dislike refreshes every list that leaves disliked songs out", () => {
    const keys: string[] = [];
    invalidateAfterDislikeChange({
        invalidateQueries: ({ queryKey }) => keys.push(queryKey.join("/")),
    });
    assert.deepEqual(keys.sort(), [
        "mix",
        "mixes",
        "recommendations/for-you",
        "recommendations/trending",
        "releases/lists",
    ]);
});
