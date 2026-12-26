import assert from "node:assert/strict";
import test from "node:test";
import { getArtistHref } from "../../utils/artistRoute.ts";

test("an artist that is only known by name gets one path segment", () => {
    assert.equal(
        getArtistHref({ id: "AC/DC", mbid: null, name: "AC/DC" }),
        "/artist/AC%2FDC",
    );
    assert.equal(
        getArtistHref({ name: "100% Dub" }, { preferLibraryId: false }),
        "/artist/100%25%20Dub",
    );
});

test("library and MusicBrainz ids stay as they are", () => {
    const mbid = "66c662b6-6e2f-4930-8610-912e24c63ed1";
    assert.equal(
        getArtistHref({ id: "cm4x1y2z30000", mbid }),
        "/artist/cm4x1y2z30000",
    );
    assert.equal(
        getArtistHref({ id: "AC/DC", mbid }, { preferLibraryId: false }),
        `/artist/${mbid}`,
    );
});
