import assert from "node:assert/strict";
import { test } from "node:test";
import {
    draftFromSaved,
    draftSummary,
    hasRoom,
    markRejected,
    MAX_CHOICES_PER_KIND,
    removeChoice,
    toChoicesInput,
    toggleOption,
    type TasteDraft,
} from "../../features/listening-preferences/tasteDraft";

const saved = draftFromSaved({
    status: "COMPLETED",
    artists: [
        { preferenceId: "p1", artistId: "a1", name: "One", available: true },
        { preferenceId: "p2", artistId: null, name: "Gone", available: false },
    ],
    genres: [{ genre: "dub", label: "Dub" }],
});
const option = (value: string) => ({ value, label: value, local: true });

test("saved artists are sent by saved id and new picks by artist id", () => {
    const draft = toggleOption(saved, "artists", option("a9"));
    assert.deepEqual(toChoicesInput(draft), {
        artists: [
            { preferenceId: "p1" },
            { preferenceId: "p2" },
            { artistId: "a9" },
        ],
        genres: ["dub"],
    });
    const kept = removeChoice(saved, "artists", "saved:p2");
    assert.deepEqual(toChoicesInput(kept).artists, [{ preferenceId: "p1" }]);
});

test("toggling picks and unpicks, and stops at the limit", () => {
    const empty: TasteDraft = { artists: [], genres: [] };
    const full = Array.from({ length: MAX_CHOICES_PER_KIND + 1 }).reduce(
        (draft: TasteDraft, _, index) =>
            toggleOption(draft, "genres", option(`g${index}`)),
        empty,
    );
    assert.equal(full.genres.length, MAX_CHOICES_PER_KIND);
    assert.equal(hasRoom(full, "genres"), false);
    assert.equal(hasRoom(full, "artists"), true);
    const fewer = toggleOption(full, "genres", option("g0"));
    assert.equal(fewer.genres.length, MAX_CHOICES_PER_KIND - 1);
});

test("a rejected save marks only the named picks", () => {
    const marked = markRejected(saved, {
        artistIds: [],
        preferenceIds: ["p1"],
        genres: "malformed",
    });
    assert.deepEqual(
        [...marked.artists, ...marked.genres].map((pick) => pick.available),
        [false, false, true],
    );
});

test("the summary uses singular and plural counts", () => {
    assert.equal(draftSummary(saved), "2 artists and 1 genre selected");
});
