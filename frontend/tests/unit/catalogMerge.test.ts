import assert from "node:assert/strict";
import test from "node:test";
import {
    ARRIVAL_WINDOW_MS,
    mergeCatalogAlbums,
    mergeCatalogArtists,
    mergeCatalogSongs,
} from "../../features/search/catalogMerge";
import {
    ownStreamingMatch,
    toDiscoverPlaybackTrack,
} from "../../features/search/discoverTrackPlayback";
import { toAddToPlaylistRef } from "../../lib/trackRef";
import { dedupeDiscoverTracks } from "../../features/search/songDedup";
import { withoutShownAlbums } from "../../features/search/searchAlbumGroups";
import type {
    CatalogAlbum,
    CatalogArtist,
    CatalogProvider,
    CatalogSong,
} from "../../lib/api/catalogSearch";

function song(
    provider: CatalogProvider,
    title: string,
    changes: Partial<CatalogSong> = {},
): CatalogSong {
    return {
        provider,
        id: `${provider}:${title}`,
        title,
        artist: "Artist",
        album: null,
        durationSec: null,
        image: null,
        isrc: null,
        mbid: null,
        listeners: null,
        ...changes,
    };
}

function arrival<Row>(
    provider: CatalogProvider,
    items: Row[],
    at = 0,
    page = 1,
) {
    return { provider, receivedAt: at, page, items };
}

const names = (rows: { name: string }[]) => rows.map((row) => row.name);

test("joins one song from several catalogs into one playable row", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("lastfm", [song("lastfm", "Hit", { mbid: "m1" })]),
            arrival("deezer", [
                song("deezer", "Hit", { image: "cover", durationSec: 200 }),
            ]),
            arrival("tidal", [
                song("tidal", "Hit", { tidalTrackId: 7, durationSec: 201 }),
            ]),
            arrival("youtube", [
                song("youtube", "Hit", { youtubeVideoId: "v1" }),
            ]),
        ],
        "query",
    );

    assert.equal(rows.length, 1);
    const { image, mbid, tidalTrackId, youtubeVideoId, durationSec } = rows[0];
    assert.deepEqual(
        { image, mbid, tidalTrackId, youtubeVideoId, durationSec },
        {
            image: "cover",
            mbid: "m1",
            tidalTrackId: 7,
            youtubeVideoId: "v1",
            durationSec: 200,
        },
    );
});

test("puts exact matches first, then songs that several catalogs found", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("deezer", [
                song("deezer", "Only Deezer"),
                song("deezer", "Shared"),
                song("deezer", "Wanted"),
            ]),
            arrival("tidal", [
                song("tidal", "Only Tidal"),
                song("tidal", "Shared"),
            ]),
        ],
        "wanted",
    );

    assert.deepEqual(names(rows), [
        "Wanted",
        "Shared",
        "Only Deezer",
        "Only Tidal",
    ]);
});

test("a later page adds facts and new rows without moving shown rows", () => {
    const first = [
        arrival("deezer", [song("deezer", "One"), song("deezer", "Two")]),
    ];
    const later = arrival(
        "tidal",
        [
            song("tidal", "Wanted"),
            song("tidal", "Two", { tidalTrackId: 2 }),
            song("tidal", "Three"),
        ],
        ARRIVAL_WINDOW_MS + 1,
    );

    const before = mergeCatalogSongs(first, "wanted");
    const after = mergeCatalogSongs([later, ...first], "wanted");

    assert.deepEqual(names(before), ["One", "Two"]);
    assert.deepEqual(names(after), ["One", "Two", "Wanted", "Three"]);
    assert.equal(after[1].tidalTrackId, 2);
});

test("a catalog without results does not start the ranking window", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("tidal", []),
            arrival(
                "deezer",
                [song("deezer", "Other")],
                ARRIVAL_WINDOW_MS - 50,
            ),
            arrival(
                "youtube",
                [song("youtube", "Wanted")],
                ARRIVAL_WINDOW_MS + 80,
            ),
        ],
        "Wanted",
    );

    assert.deepEqual(names(rows), ["Wanted", "Other"]);
});

test("a later page does not split first pages that arrive together", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("tidal", [song("tidal", "Other")], 500),
            arrival("deezer", [song("deezer", "Page Two")], 550, 2),
            arrival("lastfm", [song("lastfm", "Wanted")], 600),
        ],
        "Wanted",
    );

    assert.deepEqual(names(rows), ["Wanted", "Other", "Page Two"]);
});

test("a second page that arrives at once still goes below the first", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("deezer", [song("deezer", "One")], 0),
            arrival("deezer", [song("deezer", "Wanted")], 10, 2),
            arrival("tidal", [song("tidal", "Two")], 20, 2),
        ],
        "wanted",
    );

    assert.deepEqual(names(rows), ["One", "Wanted", "Two"]);
});

test("a row that gained a length does not absorb a longer cut", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("lastfm", [song("lastfm", "Hit")]),
            arrival(
                "deezer",
                [
                    song("deezer", "Hit", { durationSec: 200 }),
                    song("deezer", "Hit", { durationSec: 300 }),
                ],
                ARRIVAL_WINDOW_MS + 1,
            ),
        ],
        "query",
    );

    assert.deepEqual(
        rows.map((row) => row.durationSec),
        [200, 300],
    );
});

test("a row that gained an ISRC absorbs the same recording under another title", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("lastfm", [song("lastfm", "Hit")]),
            arrival(
                "deezer",
                [song("deezer", "Hit", { isrc: "X1" })],
                ARRIVAL_WINDOW_MS + 1,
            ),
            arrival(
                "tidal",
                [song("tidal", "Hit (Titel)", { isrc: "X1", tidalTrackId: 3 })],
                2 * ARRIVAL_WINDOW_MS + 2,
            ),
        ],
        "query",
    );

    assert.equal(rows.length, 1);
    assert.equal(rows[0].tidalTrackId, 3);
});

test("a row on screen stays when a slower catalog adds its length", () => {
    const owned = [
        { title: "Hit", duration: 200, album: { artist: { name: "A" } } },
    ];
    const first = arrival("lastfm", [
        song("lastfm", "Hit", { artist: "A & B" }),
    ]);
    const later = arrival(
        "deezer",
        [song("deezer", "Hit", { artist: "A & B", durationSec: 200 })],
        ARRIVAL_WINDOW_MS + 1,
    );

    const shown = (arrivals: (typeof first)[]) =>
        names(dedupeDiscoverTracks(mergeCatalogSongs(arrivals, "q"), owned));
    assert.deepEqual(shown([first]), ["Hit"]);
    assert.deepEqual(shown([first, later]), ["Hit"]);
    assert.deepEqual(shown([later]), []);
});

test("a hidden song appears when its length shows another recording", () => {
    const owned = [
        { title: "Hit", duration: 200, album: { artist: { name: "Artist" } } },
    ];
    const first = arrival("lastfm", [
        song("lastfm", "Hit"),
        song("lastfm", "Other"),
    ]);
    const cut = (durationSec: number, at: number) =>
        arrival("tidal", [song("tidal", "Hit", { durationSec })], at);
    const late = ARRIVAL_WINDOW_MS + 1;
    const more = arrival("lastfm", [song("lastfm", "More")], 3 * late, 2);
    const shown = (...arrivals: (typeof first)[]) =>
        names(dedupeDiscoverTracks(mergeCatalogSongs(arrivals, "q"), owned));

    assert.deepEqual(shown(first), ["Other"]);
    assert.deepEqual(shown(first, cut(201, late)), ["Other"]);
    assert.deepEqual(shown(first, cut(300, late)), ["Other", "Hit"]);
    // It keeps that place when further pages arrive.
    assert.deepEqual(shown(first, cut(300, late), more), [
        "Other",
        "Hit",
        "More",
    ]);
    assert.deepEqual(shown(first, cut(300, 0)), ["Hit", "Other"]);
});

test("one exact copy makes a joined row an exact match", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("deezer", [
                song("deezer", "Other"),
                song("deezer", "Heroes - 2017 Remaster"),
            ]),
            arrival("tidal", [song("tidal", "Other"), song("tidal", "Heroes")]),
        ],
        "heroes",
    );

    assert.deepEqual(names(rows), ["Heroes - 2017 Remaster", "Other"]);
});

test("an exact copy counts when one catalog lists both titles", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("deezer", [
                song("deezer", "Other"),
                song("deezer", "Heroes - 2017 Remaster"),
                song("deezer", "Heroes"),
            ]),
        ],
        "heroes",
    );

    assert.equal(rows[0].name, "Heroes - 2017 Remaster");
});

test("a catalog that repeats a song does not push it up", () => {
    const rows = mergeCatalogSongs(
        [
            arrival("deezer", [
                song("deezer", "Top"),
                song("deezer", "Repeated"),
                song("deezer", "Repeated"),
            ]),
        ],
        "query",
    );

    assert.deepEqual(names(rows), ["Top", "Repeated"]);
});

test("joins artists by name and keeps the best facts", () => {
    const artist = (
        provider: CatalogProvider,
        name: string,
        changes: Partial<CatalogArtist> = {},
    ): CatalogArtist => ({
        provider,
        id: `${provider}:${name}`,
        name,
        image: null,
        mbid: null,
        listeners: null,
        ...changes,
    });
    const rows = mergeCatalogArtists(
        [
            arrival("lastfm", [
                artist("lastfm", "Bjork Tribute"),
                artist("lastfm", "Björk", { mbid: "m1", listeners: 9 }),
            ]),
            arrival("deezer", [artist("deezer", "Bjork", { image: "face" })]),
        ],
        "bjork",
    );

    assert.deepEqual(names(rows), ["Bjork", "Bjork Tribute"]);
    assert.equal(rows[0].mbid, "m1");
    assert.equal(rows[0].image, "face");
    assert.equal(rows[0].listeners, 9);
});

function album(
    provider: CatalogProvider,
    title: string,
    changes: Partial<CatalogAlbum> = {},
): CatalogAlbum {
    return {
        provider,
        id: `${provider}:${title}`,
        title,
        artist: "Artist",
        image: null,
        kind: null,
        year: null,
        trackCount: null,
        ...changes,
    };
}

test("joins editions of an album and keeps live albums apart", () => {
    const rows = mergeCatalogAlbums(
        [
            arrival("deezer", [
                album("deezer", "Record", { image: "cover" }),
                album("deezer", "Record (Live)"),
            ]),
            arrival("tidal", [
                album("tidal", "Record (Special Edition)", { year: 2017 }),
                album("tidal", "Record", { year: 1997 }),
                album("tidal", "Record - 25th Anniversary Edition"),
                album("tidal", "Record – Deluxe Edition"),
                album("tidal", "Record (Deluxe Edition, 2011 Remaster)"),
                album("tidal", "Record (Deluxe Edition - 2011 Remaster)"),
                album("tidal", "Record [Deluxe Edition – 2011 Remaster]"),
                album("tidal", "Record - Deluxe Edition - 2011 Remaster"),
                album("tidal", "Record (Live, 2011 Remaster)"),
                album("tidal", "Record (Live / 2011 Remaster)"),
                album("tidal", "Record (Live – 2011 Remaster)"),
                album("tidal", "Record - Live, 2011 Remaster"),
                album("tidal", "Record (Live, Wembley, 1992)"),
            ]),
        ],
        "query",
    );

    assert.deepEqual(
        rows.map(({ title, image, year }) => [title, image, year]),
        [
            ["Record", "cover", 1997],
            ["Record (Live)", null, null],
            ["Record (Live, Wembley, 1992)", null, null],
        ],
    );
});

test("keeps remastered concerts of different years apart", () => {
    const rows = mergeCatalogAlbums(
        [
            arrival("deezer", [
                album("deezer", "Live at Wembley - 1986 - 2011 Remaster"),
                album("deezer", "Live at Wembley - 1992 - 2011 Remaster"),
            ]),
            arrival("tidal", [album("tidal", "Live at Wembley - 1986")]),
        ],
        "query",
    );
    assert.equal(rows.length, 2);
});

test("keeps a single apart from the album of the same name", () => {
    const rows = mergeCatalogAlbums(
        [
            arrival("deezer", [
                album("deezer", "Creep", { kind: "single" }),
                album("deezer", "Creep", { id: "deezer:2", kind: "album" }),
            ]),
            arrival("tidal", [album("tidal", "Creep", { kind: "single" })]),
        ],
        "query",
    );

    assert.deepEqual(
        rows.map(({ kind }) => kind),
        ["single", "album"],
    );
    const owned = [{ id: "1", title: "Creep", artist: { name: "Artist" } }];
    assert.deepEqual(
        withoutShownAlbums(rows, owned).map(({ kind }) => kind),
        ["single"],
    );
    const ownedSingle = [{ ...owned[0], primaryType: "Single" }];
    assert.deepEqual(
        withoutShownAlbums(rows, ownedSingle).map(({ kind }) => kind),
        ["album"],
    );
});

test("leaves out albums that the library already shows", () => {
    const external = mergeCatalogAlbums(
        [
            arrival("deezer", [
                album("deezer", "Record"),
                album("deezer", "New"),
            ]),
        ],
        "query",
    );
    const shown = [
        {
            id: "1",
            title: "Record (2011 Remaster)",
            artist: { name: "ARTIST" },
        },
    ];

    assert.deepEqual(
        withoutShownAlbums(external, shown).map(({ title }) => title),
        ["New"],
    );
});

test("a joined row plays and saves a copy under the facts of its service", () => {
    const [row] = mergeCatalogSongs(
        [
            arrival("deezer", [
                song("deezer", "Hit (Remastered)", {
                    album: "Best Of",
                    durationSec: 200,
                }),
            ]),
            arrival("tidal", [
                song("tidal", "Hit", {
                    album: "Debut",
                    durationSec: 203,
                    image: "https://img/tidal.jpg",
                    tidalTrackId: 7,
                }),
            ]),
        ],
        "query",
    );
    assert.equal(row.name, "Hit (Remastered)");

    const own = ownStreamingMatch(row, ["tidal", "ytmusic"]);
    const played = toDiscoverPlaybackTrack(row, "key", own);
    assert.equal(played.title, "Hit");
    assert.equal(played.album.title, "Debut");
    assert.equal(played.duration, 203);
    // The player sends this id when the listener likes the song.
    assert.equal(played.id, "tidal:7");
    assert.equal(toDiscoverPlaybackTrack(row, "key", null).id, "key");
    assert.equal(played.album.coverArt, "https://img/tidal.jpg");

    const matched = toDiscoverPlaybackTrack(row, "key", {
        source: "youtube",
        youtubeVideoId: "v1",
        copy: {
            title: "Hit (Single)",
            artist: "Artist",
            album: null,
            durationSec: 201,
        },
    });
    assert.equal(matched.title, "Hit (Single)");
    assert.equal(matched.album.title, "");
    assert.equal(matched.album.coverArt, row.image);
});

test("a YouTube Music song keeps its cover for the player and playlists", () => {
    const [row] = mergeCatalogSongs(
        [
            arrival("youtube", [
                song("youtube", "Hit", {
                    image: "https://img/yt.jpg",
                    youtubeVideoId: "v1",
                }),
            ]),
        ],
        "query",
    );
    const own = ownStreamingMatch(row, ["ytmusic"]);
    const played = toDiscoverPlaybackTrack(row, "key", own);
    assert.equal(played.album.coverArt, "https://img/yt.jpg");
    assert.equal(played.id, "yt:v1");
    const saved = toAddToPlaylistRef(played);
    assert.ok("youtubeVideoId" in saved);
    assert.equal(saved.thumbnailUrl, "https://img/yt.jpg");
});
