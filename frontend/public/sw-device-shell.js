// Offline page of the device library. sw.js imports this file.
//
// The page is kept only while this device has saved music. One version holds
// the complete HTML with its headers and every asset that the HTML needs. A
// version replaces the previous one only after all of its files are stored.
// It never contains API responses.

const SHELL_PATH = "/on-this-device";
const SHELL_CACHE_PREFIX = "soundspan-device-shell-v-";
// Names the version in use. Writing its single entry swaps versions.
const SHELL_INDEX_CACHE = "soundspan-device-shell-index";
const SHELL_INDEX_KEY = "/device-shell-index";
// Scripts and images that the page requests outside /_next/static/.
const SHELL_EXTRA_PATHS = [
    "/runtime-config",
    "/manifest.webmanifest",
    "/assets/images/soundspan.webp",
];
const SHELL_MAX_ASSETS = 500;
const SHELL_ASSET_PATTERN =
    /(?:\/_next\/)?static\/(?:chunks|css|media)\/[\w\-.~%()[\]@+/]+\.(?:js|css|woff2?|otf|ttf)/g;
const SHELL_CSS_URL_PATTERN = /url\(\s*["']?([^"')]+)["']?\s*\)/g;
// A home server that is out of reach often drops packets without an answer.
const NAVIGATION_TIMEOUT_MS = 10_000;
// A proxy answers with these while the server behind it is down.
const GATEWAY_FAILURES = [502, 503, 504];
// How long a failed navigation proves that the server is silent.
const SILENCE_MS = 15_000;

// undefined: not read yet. null: this device keeps no offline page.
let currentShell;
let shellWork = Promise.resolve();
let silentUntil = 0;

function isServerSilent() {
    return Date.now() < silentUntil;
}

async function loadDeviceShell() {
    if (currentShell !== undefined) return currentShell;
    const index = await caches.open(SHELL_INDEX_CACHE);
    const entry = await index.match(SHELL_INDEX_KEY);
    const stored = entry ? await entry.json() : null;
    // A swap can finish while this read waits.
    if (currentShell === undefined) currentShell = stored;
    return currentShell;
}

function findAssetPaths(text) {
    const found = text.match(SHELL_ASSET_PATTERN) ?? [];
    return found.map((path) =>
        path.startsWith("/_next/") ? path : `/_next/${path}`,
    );
}

function findStyleAssets(text, stylePath) {
    const base = new URL(stylePath, self.location.origin);
    return Array.from(text.matchAll(SHELL_CSS_URL_PATTERN), ([, reference]) =>
        reference.startsWith("data:") ? null : new URL(reference, base),
    )
        .filter((url) => url?.origin === self.location.origin)
        .map((url) => url.pathname);
}

async function fetchShellFile(path) {
    const response = await fetch(path, { cache: "no-store" });
    return response.ok && !response.redirected ? response : null;
}

/** Stores one file and returns the paths of the files that it needs. */
async function storeShellFile(cache, path) {
    const response = await fetchShellFile(path);
    // Scripts load the player and other parts later, so a file that only
    // another file names is as necessary as one that the page names.
    if (!response) throw new Error("The offline page is incomplete");
    const text = /\.(?:js|css)$/.test(path)
        ? await response.clone().text()
        : "";
    await cache.put(path, response);
    if (path.endsWith(".css")) return findStyleAssets(text, path);
    return findAssetPaths(text);
}

async function storeShellAssets(cache, required) {
    const stored = new Set();
    const waiting = [...required];
    while (waiting.length > 0) {
        const path = waiting.shift();
        if (stored.has(path)) continue;
        if (stored.size >= SHELL_MAX_ASSETS) {
            throw new Error("The offline page has too many files");
        }
        stored.add(path);
        waiting.push(...(await storeShellFile(cache, path)));
    }
    return [...stored];
}

async function deleteOtherShells(keepName) {
    const names = await caches.keys();
    await Promise.all(
        names
            .filter(
                (name) =>
                    name.startsWith(SHELL_CACHE_PREFIX) && name !== keepName,
            )
            .map((name) => caches.delete(name)),
    );
}

async function buildDeviceShell(page, required, fingerprint) {
    const cacheName = SHELL_CACHE_PREFIX + crypto.randomUUID();
    const cache = await caches.open(cacheName);
    try {
        const paths = await storeShellAssets(cache, required);
        await cache.put(SHELL_PATH, page);
        const next = { cacheName, fingerprint, paths };
        const index = await caches.open(SHELL_INDEX_CACHE);
        await index.put(SHELL_INDEX_KEY, Response.json(next));
        currentShell = next;
    } catch (error) {
        await caches.delete(cacheName);
        throw error;
    }
    await deleteOtherShells(cacheName);
}

async function updateDeviceShell() {
    const page = await fetchShellFile(SHELL_PATH);
    if (!page) throw new Error("The offline page is not available");
    const html = await page.clone().text();
    const required = [...new Set(findAssetPaths(html)), ...SHELL_EXTRA_PATHS];
    // Asset names contain content hashes, so equal names mean an equal page.
    const fingerprint = required.toSorted().join("\n");
    const current = await loadDeviceShell();
    if (
        current?.fingerprint === fingerprint &&
        (await caches.has(current.cacheName))
    ) {
        return;
    }
    await buildDeviceShell(page, required, fingerprint);
}

async function dropDeviceShell() {
    currentShell = null;
    await caches.delete(SHELL_INDEX_CACHE);
    await deleteOtherShells(null);
}

/**
 * Runs keep and drop requests in order. A failure keeps the old version. The
 * result says whether the request is done, so that the page can repeat it.
 */
function handleShellMessage(type) {
    const work =
        type === "KEEP_DEVICE_SHELL"
            ? updateDeviceShell
            : type === "DROP_DEVICE_SHELL"
              ? dropDeviceShell
              : null;
    if (!work) return null;
    const done = shellWork.then(work).then(
        () => true,
        () => false,
    );
    shellWork = done;
    // After a failed update the previous version still opens the app.
    return done.then((ok) => ({ ok, isReady: Boolean(currentShell) }));
}

function isShellCache(name) {
    return name === SHELL_INDEX_CACHE || name.startsWith(SHELL_CACHE_PREFIX);
}

async function matchShell(shell, path) {
    const cache = await caches.open(shell.cacheName);
    // The page varies on router headers that a plain navigation never sends.
    return cache.match(path, { ignoreVary: true });
}

async function fetchNavigation(request) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(new Error("The server does not answer")),
            NAVIGATION_TIMEOUT_MS,
        );
    });
    try {
        return await Promise.race([fetch(request), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

async function openPageOrShell(request, url) {
    const shell = await loadDeviceShell();
    if (!shell) return fetch(request);
    const isShellPage = url.pathname === SHELL_PATH;
    // The redirect below already proved that the server is silent.
    if (isShellPage && isServerSilent()) {
        return (await matchShell(shell, SHELL_PATH)) ?? fetch(request);
    }
    let failure;
    try {
        const response = await fetchNavigation(request);
        if (!GATEWAY_FAILURES.includes(response.status)) {
            silentUntil = 0;
            return response;
        }
        failure = { response };
    } catch (error) {
        failure = { error };
    }
    silentUntil = Date.now() + SILENCE_MS;
    if (!isShellPage) return Response.redirect(SHELL_PATH, 302);
    const page = await matchShell(shell, SHELL_PATH);
    if (page) return page;
    if (failure.response) return failure.response;
    throw failure.error;
}

async function openShellAsset(request, url) {
    const shell = await loadDeviceShell();
    const isKept = shell?.paths.includes(url.pathname);
    const stored = isKept ? await matchShell(shell, url.pathname) : undefined;
    return stored ?? fetch(request);
}

/**
 * Answers page loads and page files when this device keeps an offline page.
 * Returns null when the request must take its normal path.
 */
function respondFromDeviceShell(request, url) {
    if (currentShell === null || url.origin !== self.location.origin) {
        return null;
    }
    if (request.mode === "navigate") {
        const isPage = !/^\/(?:api|rest)(?:\/|$)/.test(url.pathname);
        return isPage ? openPageOrShell(request, url) : null;
    }
    const isStaticAsset = url.pathname.startsWith("/_next/static/");
    const isSilentExtra =
        isServerSilent() && SHELL_EXTRA_PATHS.includes(url.pathname);
    if (!isStaticAsset && !isSilentExtra) return null;
    if (currentShell && !currentShell.paths.includes(url.pathname)) return null;
    return openShellAsset(request, url);
}

self.deviceShell = {
    handleMessage: handleShellMessage,
    isCache: isShellCache,
    respond: respondFromDeviceShell,
};

// Read the index early, so that most requests are decided without a wait.
void loadDeviceShell().catch(() => undefined);
