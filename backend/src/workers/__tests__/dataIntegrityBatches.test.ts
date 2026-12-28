import {
    addDiscoveryAlbumMarkers,
    addDownloadJobMarkers,
    createDiscoveryMarkers,
    findMislocatedAlbums,
    findReleasableAlbums,
} from "../dataIntegrityBatches";

describe("data-integrity batch decisions", () => {
    it("builds normalized bounded discovery markers from selected fields", () => {
        const markers = createDiscoveryMarkers(10);
        addDownloadJobMarkers(markers, [
            {
                targetMbid: "rg-requested",
                metadata: {
                    albumTitle: "  Album One ",
                    artistName: "Artist One",
                    artistMbid: "artist-mbid-1",
                },
            },
        ]);
        addDiscoveryAlbumMarkers(markers, [
            {
                artistName: "ARTIST TWO",
                artistMbid: null,
            },
        ]);

        expect(markers.artistNames).toEqual(
            new Set(["artist one", "artist two"]),
        );
        expect(markers.artistMbids).toEqual(new Set(["artist-mbid-1"]));
    });

    it("ignores job metadata without names", () => {
        const markers = createDiscoveryMarkers(10);
        addDownloadJobMarkers(markers, [
            {
                targetMbid: "rg-requested",
                metadata: { artistName: 123, artistMbid: {} },
            },
            { targetMbid: "rg-requested", metadata: null },
        ]);
        expect(markers.artistNames.size + markers.artistMbids.size).toBe(0);
    });

    it("selects only matching albums without protected artist state", () => {
        const markers = createDiscoveryMarkers(10);
        addDiscoveryAlbumMarkers(markers, [
            {
                artistName: "Discovery Artist",
                artistMbid: "artist-match",
            },
        ]);
        addDownloadJobMarkers(markers, [
            {
                targetMbid: "rg-requested",
                metadata: {
                    albumTitle: "Greatest Hits",
                    artistName: "Downloaded Artist",
                },
            },
        ]);
        const albums = [
            {
                id: "move",
                rgMbid: "rg-move",
                title: "Greatest Hits",
                artistId: "artist-move",
                artist: { name: "Downloaded Artist", mbid: null },
            },
            {
                id: "same-title",
                rgMbid: "rg-same-title",
                title: "Greatest Hits",
                artistId: "artist-same-title",
                artist: { name: "Other", mbid: null },
            },
            {
                id: "owned",
                rgMbid: "rg-owned",
                title: "Other",
                artistId: "artist-owned",
                artist: { name: "Discovery Artist", mbid: null },
            },
            {
                id: "liked",
                rgMbid: "rg-liked",
                title: "Other",
                artistId: "artist-liked",
                artist: { name: "Other", mbid: "artist-match" },
            },
        ];

        expect(
            findMislocatedAlbums(
                albums,
                markers,
                new Set(["artist-owned"]),
                new Set(["artist-match"]),
            ).map((album) => album.id),
        ).toEqual(["move"]);
    });

    it("releases albums without a download of the same release or artist", () => {
        const albums = [
            {
                id: "by-mbid",
                rgMbid: "rg-1",
                title: "One",
                artistId: "artist-1",
                artist: { name: "A", mbid: null },
            },
            {
                id: "by-title",
                rgMbid: "rg-2",
                title: "Two",
                artistId: "artist-2",
                artist: { name: "B", mbid: null },
            },
            {
                id: "by-job",
                rgMbid: "rg-3",
                title: "Three",
                artistId: "artist-3",
                artist: { name: "C", mbid: null },
            },
            {
                id: "by-link",
                rgMbid: "rg-5",
                title: "Renamed",
                artistId: "artist-5",
                artist: { name: "E", mbid: null },
            },
            {
                id: "by-job-release",
                rgMbid: "rg-requested",
                title: "Requested",
                artistId: "artist-6",
                artist: { name: "Guest", mbid: null },
            },
            {
                id: "same-title",
                rgMbid: "rg-4",
                title: "Two",
                artistId: "artist-4",
                artist: { name: "D", mbid: null },
            },
        ];
        const jobMarkers = createDiscoveryMarkers(10);
        addDownloadJobMarkers(jobMarkers, [
            {
                targetMbid: "rg-requested",
                metadata: { artistName: "C", albumTitle: "Requested" },
            },
        ]);

        expect(
            findReleasableAlbums(
                albums,
                [
                    {
                        catalogAlbumId: null,
                        rgMbid: "rg-1",
                        albumTitle: "ignored",
                        artistName: "ignored",
                    },
                    {
                        catalogAlbumId: "by-link",
                        rgMbid: "different",
                        albumTitle: " TWO ",
                        artistName: " b ",
                    },
                ],
                jobMarkers,
            ).map((album) => album.id),
        ).toEqual(["same-title"]);
    });

    it("rejects marker growth beyond the configured bound", () => {
        const markers = createDiscoveryMarkers(1);
        expect(() =>
            addDiscoveryAlbumMarkers(markers, [
                { artistName: "a", artistMbid: null },
                { artistName: "b", artistMbid: null },
            ]),
        ).toThrow("discovery marker bound");
    });
});
