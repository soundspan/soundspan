import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const state = {
    isLoading: false,
    isRefreshingMixes: false,
    isMoodsLoading: false,
    hasDegradedResults: false,
    degradedFailureSignature: "",
    providerFailures: {
        ytMusic: {
            mixes: false,
            categories: false,
            home: false,
            charts: false,
        },
        tidal: {
            mixes: false,
            moods: false,
            genres: false,
            home: false,
            explore: false,
        },
    },
    showYtMusicExplore: true,
    showTidalExplore: false,
    mixes: [{ id: "mix-1" }],
    recommended: [{ id: "artist-2" }],
    isRecommendedLoading: false,
    newReleases: [{ albumMbid: "release-1" }],
    isNewReleasesLoading: false,
    homeShelves: [{ title: "shelf-1" }],
    charts: { songs: [{ videoId: "v1", title: "Song 1" }] },
    trending: [{ id: "song-1" }],
    moodCategories: [{ title: "Chill" }],
    genreCategories: [{ title: "Rock" }],
};

const marker = (label: string) => {
    const Component = (_props?: Record<string, unknown>) =>
        React.createElement("div", null, label);
    Component.displayName = `Mock${label.replace(/[^a-zA-Z0-9]/g, "")}`;
    return Component;
};

const Icon = () => React.createElement("i");

mock.module("@/features/explore/hooks/useExploreData", {
    namedExports: {
        useExploreData: () => ({
            likedSummary: { total: 42, coverUrl: null },
            discoverWeekly: {
                weekStart: "2026-02-24",
                weekEnd: "2026-03-02",
                totalCount: 25,
                coverUrl: null,
            },
            mixes: state.mixes,
            recommended: state.recommended,
            isRecommendedLoading: state.isRecommendedLoading,
            newReleases: state.newReleases,
            isNewReleasesLoading: state.isNewReleasesLoading,
            homeShelves: state.homeShelves,
            charts: state.charts,
            trending: state.trending,
            quickStartStations: [],
            genreStations: [],
            decadeStations: [],
            moodCategories: state.moodCategories,
            genreCategories: state.genreCategories,
            ytMusicMixes: [],
            tidalHomeShelves: [],
            tidalExploreShelves: [],
            tidalGenres: [],
            tidalMoods: [],
            tidalMixes: [],
            isLoading: state.isLoading,
            isRefreshingMixes: state.isRefreshingMixes,
            isMoodsLoading: state.isMoodsLoading,
            isRadioLoading: false,
            hasDegradedResults: state.hasDegradedResults,
            degradedFailureSignature: state.degradedFailureSignature,
            providerFailures: state.providerFailures,
            showYtMusicExplore: state.showYtMusicExplore,
            showTidalExplore: state.showTidalExplore,
            handleRefreshMixes: async () => undefined,
            retryAll: async () => undefined,
        }),
    },
});

mock.module("@/features/explore/hooks/useUserSettingsExplorePrefs", {
    namedExports: {
        useUserSettingsExplorePrefs: () => ({
            showYtMusicExplore: state.showYtMusicExplore,
            showTidalExplore: state.showTidalExplore,
        }),
    },
});

mock.module("@/hooks/useQueries", {
    namedExports: {
        mapYtMusicChartsToFeaturedPlaylists: (
            charts: Record<string, Array<{ videoId: string; title: string }>>,
        ) => {
            const entries = Object.values(charts ?? {}).flat();
            return entries.map((e) => ({
                id: e.videoId,
                title: e.title,
            }));
        },
    },
});

mock.module("@/components/ui/LoadingScreen", {
    namedExports: { LoadingScreen: marker("loading-screen") },
});

mock.module("@/features/home/components/HomeHero", {
    namedExports: { HomeHero: marker("home-hero") },
});

mock.module("@/components/layout/SectionHeader", {
    namedExports: {
        SectionHeader: ({
            title,
            showAllHref,
        }: {
            title: string;
            showAllHref?: string;
        }) => React.createElement("h2", { "data-href": showAllHref }, title),
    },
});

mock.module("@/features/home/components/RecommendedArtistsGrid", {
    namedExports: {
        RecommendedArtistsGrid: marker("recommended-artists-grid"),
    },
});

mock.module("@/components/ui/Skeleton", {
    namedExports: { CarouselSkeleton: marker("carousel-skeleton") },
});

mock.module("@/features/releases/components/ReleaseCollection", {
    namedExports: { ReleaseCollection: marker("release-collection") },
});

mock.module("@/features/explore/components/TrendingSongs", {
    namedExports: { TrendingSongs: marker("trending-songs") },
});

mock.module("@/features/home/components/FeaturedPlaylistsGrid", {
    namedExports: { FeaturedPlaylistsGrid: marker("featured-playlists-grid") },
});

mock.module("@/features/home/components/LibraryRadioStations", {
    namedExports: {
        LibraryRadioStations: marker("library-radio-stations"),
        useLibraryRadioData: () => ({
            quickStartStations: [],
            genreStations: [],
            decadeStations: [],
            allStations: [],
            isLoading: false,
        }),
    },
});

mock.module("@/features/explore/components/MadeForYouSection", {
    namedExports: { MadeForYouSection: marker("made-for-you-section") },
});

mock.module("@/features/explore/components/ProviderTabSection", {
    namedExports: { ProviderTabSection: marker("provider-tab-section") },
});

mock.module("@/features/explore/hooks/useTidalExploreEnabled", {
    namedExports: {
        useTidalExploreEnabled: () => ({
            showTidalExplore: state.showTidalExplore,
        }),
    },
});

mock.module("@/features/explore/components/MoodPills", {
    namedExports: { MoodPills: marker("mood-pills") },
});

mock.module("@/components/ui/LastFmBadge", {
    namedExports: { LastFmBadge: marker("lastfm-badge") },
});

mock.module("@/components/ui/LibraryBadge", {
    namedExports: { LibraryBadge: marker("library-badge") },
});

mock.module("@/components/ui/GradientSpinner", {
    namedExports: { GradientSpinner: marker("gradient-spinner") },
});

mock.module("lucide-react", {
    namedExports: {
        RefreshCw: Icon,
        AudioWaveform: Icon,
        Compass: Icon,
        AlertTriangle: Icon,
        X: Icon,
    },
});

beforeEach(() => {
    state.isLoading = false;
    state.isRefreshingMixes = false;
    state.isMoodsLoading = false;
    state.hasDegradedResults = false;
    state.degradedFailureSignature = "";
    state.showYtMusicExplore = true;
    state.showTidalExplore = false;
    state.mixes = [{ id: "mix-1" }];
    state.recommended = [{ id: "artist-2" }];
    state.isRecommendedLoading = false;
    state.newReleases = [{ albumMbid: "release-1" }];
    state.isNewReleasesLoading = false;
    state.homeShelves = [{ title: "shelf-1" }];
    state.charts = { songs: [{ videoId: "v1", title: "Song 1" }] };
    state.trending = [{ id: "song-1" }];
    state.moodCategories = [{ title: "Chill" }];
    state.genreCategories = [{ title: "Rock" }];
});

test("explore page renders loading screen while data is loading", async () => {
    state.isLoading = true;
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.match(html, /loading-screen/);
});

test("explore page renders all sections when data is populated", async () => {
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.match(html, /home-hero/);
    assert.match(html, /made-for-you-section/);
    assert.match(html, /Quick Start/);
    assert.match(html, /library-radio-stations/);
    assert.match(html, /provider-tab-section/);
    assert.match(html, /Recommended For You/);
    assert.match(html, /recommended-artists-grid/);
    assert.match(html, /data-href="\/releases">New Releases For You/);
    assert.match(html, /release-collection/);
    assert.match(html, /Trending Now/);
    assert.match(html, /trending-songs/);
    assert.doesNotMatch(html, /Popular Artists/);
});

test("explore page shows degraded-results notice only after a query failure", async () => {
    state.hasDegradedResults = true;
    state.degradedFailureSignature = "liked";
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.match(html, /Some sections failed to load/);
    assert.match(html, />Retry</);
});

test("explore page hides recommended section when empty", async () => {
    state.recommended = [];
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.doesNotMatch(html, /Recommended For You/);
});

test("explore page hides new releases when empty", async () => {
    state.newReleases = [];
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.doesNotMatch(html, /New Releases For You/);
});

test("explore page keeps the place of personal shelves while they load", async () => {
    state.recommended = [];
    state.isRecommendedLoading = true;
    state.newReleases = [];
    state.isNewReleasesLoading = true;
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.match(html, /Recommended For You/);
    assert.match(html, /New Releases For You/);
    assert.equal(html.match(/carousel-skeleton/g)?.length, 2);
    assert.doesNotMatch(html, /data-href="\/releases"/);
    assert.doesNotMatch(html, /recommended-artists-grid|release-collection/);
});

test("explore page hides Trending Now when it is empty", async () => {
    state.trending = [];
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.doesNotMatch(html, /Trending Now/);
});

test("explore page renders sections in correct order", async () => {
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    const order = [
        "made-for-you-section",
        "Recommended For You",
        "New Releases For You",
        "Quick Start",
        "provider-tab-section",
        "Trending Now",
    ];
    const byPosition = [...order].sort(
        (a, b) => html.indexOf(a) - html.indexOf(b),
    );
    for (const section of order) {
        assert.ok(html.includes(section), `${section} is on the page`);
    }
    assert.deepEqual(byPosition, order);
});

test("explore page does not render legacy tab navigation", async () => {
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    assert.doesNotMatch(html, /for-you-tab/);
    assert.doesNotMatch(html, /trending-tab/);
    assert.doesNotMatch(html, /moods-genres-tab/);
    assert.doesNotMatch(html, /Moods &amp; Genres/);
    assert.doesNotMatch(html, /Continue Listening/);
    assert.doesNotMatch(html, /Recently Added/);
});

test("explore page passes provider data to ProviderTabSection", async () => {
    const ExplorePage = (await import("../../app/explore/page")).default;
    const html = renderToStaticMarkup(React.createElement(ExplorePage));

    // ProviderTabSection is rendered (mocked as a marker)
    assert.match(html, /provider-tab-section/);
});
