import { logger as rootLogger } from "../../utils/logger";
import { redisClient } from "../../utils/redis";
import { coalesceInFlightByKey } from "../../utils/singleflight";
import { withinBudget } from "../../utils/withTimeout";
import { lastFmService } from "../lastfm";
import { normalizeCacheQuery } from "../search";
import { isYtMusicEnabled } from "../youtubeMusicCredentials";
import { loadDeezerArtists, loadDeezerSongs } from "./deezerCatalog";
import { loadLastFmArtists, loadLastFmSongs } from "./lastFmCatalog";
import {
    loadTidalArtists,
    loadTidalSongs,
    withTidalListener,
} from "./tidalCatalog";
import type {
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

type Page = CatalogPage<CatalogSong> | CatalogPage<CatalogArtist>;

/** One catalog lookup for one listener. */
export interface CatalogSearchRequest extends CatalogPageRequest {
    provider: CatalogProvider;
    type: CatalogResultType;
}

const inFlight = new Map<string, Promise<Page>>();

// Names the results that may be shared. Listeners with their own TIDAL account
// can see different catalogs, so a session never reads another session's page.
function cacheKey(request: CatalogSearchRequest, scope: string): string {
    const { provider, type, page, query } = request;
    return `search:catalog:${provider}:${scope}:${type}:${page}:${normalizeCacheQuery(query)}`;
}

async function readCache(key: string): Promise<Page | null> {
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
    redisClient
        .setEx(key, CACHE_TTL_SECONDS, JSON.stringify(page))
        .catch((error: unknown) =>
            logger.debug("Catalog cache write failed", { error }),
        );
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
    return coalesceInFlightByKey(inFlight, key, async () => {
        const page = await load();
        writeCache(key, page);
        return page;
    });
}

async function searchLastFm(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    if (!(await lastFmService.isConfigured())) return null;
    return loadCached(cacheKey(request, "all"), () =>
        request.type === "songs"
            ? loadLastFmSongs(request)
            : loadLastFmArtists(request),
    );
}

async function searchDeezer(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    return loadCached(cacheKey(request, "all"), () =>
        request.type === "songs"
            ? loadDeezerSongs(request)
            : loadDeezerArtists(request),
    );
}

async function searchTidal(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    return withTidalListener(request.userId, (listener) =>
        loadCached(cacheKey(request, listener), () =>
            request.type === "songs"
                ? loadTidalSongs(listener, request)
                : loadTidalArtists(listener, request),
        ),
    );
}

async function searchYouTube(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    if (!(await isYtMusicEnabled())) return null;
    if (request.type !== "songs") return { items: [], hasMore: false };
    return loadCached(cacheKey(request, "all"), () =>
        loadYouTubeSongs(request),
    );
}

const SEARCHES: Record<
    CatalogProvider,
    (request: CatalogSearchRequest) => Promise<Page | null>
> = {
    lastfm: searchLastFm,
    deezer: searchDeezer,
    tidal: searchTidal,
    youtube: searchYouTube,
};

/**
 * Search one catalog. Null means that this listener cannot use the catalog.
 * Throws when the catalog fails or misses the time limit.
 */
export async function searchCatalog(
    request: CatalogSearchRequest,
): Promise<Page | null> {
    const limit = request.page === 1 ? FIRST_PAGE_MS : LATER_PAGE_MS;
    return withinBudget(
        () => SEARCHES[request.provider](request),
        Date.now() + limit,
    );
}
