import { logger as rootLogger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { coalesceInFlightByKey } from "../../utils/singleflight";
import { withinBudget } from "../../utils/withTimeout";
import { lastFmService } from "../lastfm";
import { LastFmAccessError } from "../lastfmAccess";
import { normalizeCacheQuery } from "../search";
import { isYtMusicEnabled } from "../youtubeMusicCredentials";
import {
    loadDeezerAlbums,
    loadDeezerArtists,
    loadDeezerSongs,
} from "./deezerCatalog";
import { loadLastFmArtists, loadLastFmSongs } from "./lastFmCatalog";
import {
    loadTidalAlbums,
    loadTidalArtists,
    loadTidalSongs,
    tidalAccountKey,
    type TidalSearcher,
    withTidalListener,
} from "./tidalCatalog";
import type {
    CatalogAlbum,
    CatalogArtist,
    CatalogPage,
    CatalogPageRequest,
    CatalogProvider,
    CatalogResultType,
    CatalogSong,
} from "./types";
import { loadYouTubeSongs } from "./youtubeCatalog";

const logger = rootLogger.child("CatalogSearch");
const CACHE_TTL_SECONDS = 900;
const CACHE_READ_MS = 500;
// The first page decides how fast Search feels. Later pages load on scroll.
const FIRST_PAGE_MS = 3_000;
const LATER_PAGE_MS = 10_000;

// Callers stop waiting at their limit, but their loads continue. This bounds
// the queue that a burst of different searches can build behind one provider.
const MAX_LOADS_PER_PROVIDER = 20;

type Page =
    | CatalogPage<CatalogSong>
    | CatalogPage<CatalogArtist>
    | CatalogPage<CatalogAlbum>;

const NO_RESULTS: Page = { items: [], hasMore: false };

/** One catalog lookup for one listener. */
export interface CatalogSearchRequest extends CatalogPageRequest {
    provider: CatalogProvider;
    type: CatalogResultType;
}

const inFlight = new Map<string, Promise<Page>>();

// The scope keeps results apart that differ between TIDAL accounts.
function cacheKey(request: CatalogSearchRequest, scope: string): string {
    const { provider, type, page, query } = request;
    return `search:catalog:${provider}:${scope}:${type}:${page}:${normalizeCacheQuery(query)}`;
}

async function readCache(key: string): Promise<Page | null> {
    // The client queues commands without a limit while it reconnects.
    if (!redisClient.isReady) return null;
    try {
        const cached = await withinBudget(
            () => redisClient.get(key),
            Date.now() + CACHE_READ_MS,
        );
        return cached ? (JSON.parse(cached) as Page) : null;
    } catch (error) {
        logger.debug("Catalog cache read failed", { error });
        return null;
    }
}

function writeCache(key: string, page: Page): void {
    if (!redisClient.isReady) return;
    redisClient
        .setEx(key, CACHE_TTL_SECONDS, JSON.stringify(page))
        .catch((error: unknown) =>
            logger.debug("Catalog cache write failed", { error }),
        );
}

function requireFreeSlot(key: string): void {
    const providerPrefix = key.split(":", 3).join(":") + ":";
    const running = [...inFlight.keys()].filter((other) =>
        other.startsWith(providerPrefix),
    );
    if (running.length >= MAX_LOADS_PER_PROVIDER)
        throw new Error("Too many catalog searches are running");
}

/**
 * Serve a page from the cache or load it once for every waiting caller. A
 * failed load is not cached. A load that outlives its caller still fills the
 * cache for the next one.
 */
async function loadCached(
    key: string,
    load: () => Promise<Page>,
): Promise<Page> {
    const cached = await readCache(key);
    if (cached) return cached;
    if (!inFlight.has(key)) requireFreeSlot(key);
    return coalesceInFlightByKey(inFlight, key, async () => {
        const page = await load();
        writeCache(key, page);
        return page;
    });
}

/** Null when Last.fm refuses the key. The first call after a restart finds out. */
async function loadLastFmPage(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    try {
        return await loadCached(cacheKey(request, "all"), () =>
            request.type === "songs"
                ? loadLastFmSongs(request)
                : loadLastFmArtists(request),
        );
    } catch (error) {
        if (error instanceof LastFmAccessError) return null;
        throw error;
    }
}

async function searchLastFm(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    if (!(await lastFmService.hasReadAccess())) return null;
    if (request.type === "albums") return NO_RESULTS;
    const page = await loadLastFmPage(request);
    if (!page) return null;
    // The cached page can come from another spelling of the same search.
    return page.alias
        ? { ...page, alias: { ...page.alias, original: request.query } }
        : page;
}

function loadDeezer(request: CatalogSearchRequest): Promise<Page> {
    switch (request.type) {
        case "songs":
            return loadDeezerSongs(request);
        case "artists":
            return loadDeezerArtists(request);
        case "albums":
            return loadDeezerAlbums(request);
    }
}

async function searchDeezer(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    return loadCached(cacheKey(request, "all"), () => loadDeezer(request));
}

function loadTidal(
    searcher: TidalSearcher,
    request: CatalogSearchRequest,
): Promise<Page> {
    switch (request.type) {
        case "songs":
            return loadTidalSongs(searcher, request);
        case "artists":
            return loadTidalArtists(searcher, request);
        case "albums":
            return loadTidalAlbums(searcher, request);
    }
}

async function searchTidal(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    return withTidalListener(request.userId, async (listener) => {
        const account = await tidalAccountKey(listener);
        return loadCached(cacheKey(request, account), () =>
            loadTidal({ listener, account }, request),
        );
    });
}

async function searchYouTube(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    if (!(await isYtMusicEnabled())) return null;
    if (request.type !== "songs") return NO_RESULTS;
    return loadCached(cacheKey(request, "all"), () =>
        loadYouTubeSongs(request),
    );
}

function searchProvider(request: CatalogSearchRequest): Promise<Page | null> {
    switch (request.provider) {
        case "lastfm":
            return searchLastFm(request);
        case "deezer":
            return searchDeezer(request);
        case "tidal":
            return searchTidal(request);
        case "youtube":
            return searchYouTube(request);
    }
}

/**
 * Search one catalog. Null means that this listener cannot use the catalog.
 * Throws when the catalog fails or misses the time limit.
 */
export async function searchCatalog(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    const limit = request.page === 1 ? FIRST_PAGE_MS : LATER_PAGE_MS;
    return withinBudget(() => searchProvider(request), Date.now() + limit);
}
