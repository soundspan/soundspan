import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const ORIGIN = "https://music.test";
const PAGE = "/on-this-device";
const publicFile = (name: string) =>
    readFileSync(new URL(`../../public/${name}`, import.meta.url), "utf8");

class FakeCache {
    readonly entries = new Map<string, Response>();
    readonly credentials = new Set<string>();
    private key = (request: string | Request) =>
        new URL(typeof request === "string" ? request : request.url, ORIGIN)
            .pathname;
    async put(request: string | Request, response: Response) {
        this.entries.set(this.key(request), response);
        const holdsCredential =
            typeof request !== "string" && request.headers.has("Authorization");
        if (holdsCredential) this.credentials.add(this.key(request));
    }
    async match(request: string | Request) {
        return this.entries.get(this.key(request))?.clone();
    }
    async addAll() {}
    async keys() {
        return [...this.entries.keys()].map((path) => ({
            url: ORIGIN + path,
            headers: new Headers(
                this.credentials.has(path) ? { Authorization: "x" } : {},
            ),
        }));
    }
    async delete(request: string | Request) {
        return this.entries.delete(this.key(request));
    }
}

/** Builds the files of one deployment. Names carry its version. */
function deployment(version: string): Map<string, string> {
    const script = `/_next/static/chunks/main-${version}.js`;
    const style = `/_next/static/chunks/style-${version}.css`;
    return new Map([
        [
            PAGE,
            `<script src="${script}"></script><link href="${style}">page ${version}`,
        ],
        [script, `load("static/chunks/lazy-${version}.js")`],
        [`/_next/static/chunks/lazy-${version}.js`, "lazy"],
        [style, `src: url(../media/font-${version}.woff2)`],
        [`/_next/static/media/font-${version}.woff2`, "font"],
        ["/runtime-config", "config"],
        ["/manifest.webmanifest", "manifest"],
        ["/assets/images/soundspan.webp", "logo"],
    ]);
}

function startWorker(stores = new Map<string, FakeCache>()) {
    const listeners = new Map<string, (event: object) => void>();
    const server = {
        files: deployment("v1"),
        isUp: true,
        /** Status that every request gets instead of its file. */
        failure: null as number | null,
        requests: 0,
    };
    const caches = {
        open: async (name: string) => {
            if (!stores.has(name)) stores.set(name, new FakeCache());
            return stores.get(name)!;
        },
        has: async (name: string) => stores.has(name),
        keys: async () => [...stores.keys()],
        delete: async (name: string) => stores.delete(name),
        match: async (request: Request) => {
            for (const store of stores.values()) {
                const found = await store.match(request);
                if (found) return found;
            }
        },
    };
    const fetchFile = async (request: string | Request) => {
        server.requests += 1;
        if (!server.isUp) throw new TypeError("Failed to fetch");
        const url = typeof request === "string" ? request : request.url;
        const { pathname } = new URL(url, ORIGIN);
        if (server.failure) {
            return new Response("proxy", { status: server.failure });
        }
        const body = server.files.get(pathname);
        return new Response(body ?? "missing", {
            status: body === undefined ? 404 : 200,
            headers: { "Content-Security-Policy": `nonce for ${pathname}` },
        });
    };
    const context = vm.createContext({
        caches,
        crypto,
        fetch: fetchFile,
        Response: Object.assign(
            function (...args: ConstructorParameters<typeof Response>) {
                return new Response(...args);
            },
            {
                json: (value: unknown) => Response.json(value),
                redirect: (path: string, status: number) =>
                    Response.redirect(ORIGIN + path, status),
            },
        ),
        URL,
        setTimeout,
        clearTimeout,
        importScripts: (path: string) =>
            vm.runInContext(publicFile(path.slice(1)), context),
        self: {
            location: { origin: ORIGIN },
            addEventListener: (type: string, listener: () => void) =>
                listeners.set(type, listener),
            clients: { claim() {} },
            skipWaiting() {},
        },
    });
    vm.runInContext(publicFile("sw.js"), context);
    const dispatch = (type: string, fields: object) => {
        const work: Promise<unknown>[] = [];
        const event = {
            ...fields,
            waitUntil: (task: Promise<unknown>) => work.push(task),
            respondWith: (task: Promise<unknown>) => work.push(task),
        };
        listeners.get(type)!(event);
        return work;
    };
    /** Resolves with the worker's answer. */
    const ask = async (type: string) => {
        const answers: {
            ok?: boolean;
            isReady?: boolean;
            capabilities?: string[];
        }[] = [];
        const port = {
            postMessage: (answer: (typeof answers)[0]) => answers.push(answer),
        };
        await Promise.all(
            dispatch("message", { data: { type }, ports: [port] }),
        );
        return answers[0];
    };
    const send = async (type: string) => (await ask(type))?.ok;
    /** Undefined means that the browser handles the request itself. */
    const request = async (
        path: string,
        mode = "cors",
        headers: Record<string, string> = {},
    ) => {
        const [answer] = dispatch("fetch", {
            request: {
                url: ORIGIN + path,
                method: "GET",
                mode,
                headers: new Headers(headers),
            },
        });
        return (await answer) as Response | undefined;
    };
    return {
        stores,
        server,
        ask,
        send,
        request,
        activate: () => Promise.all(dispatch("activate", {})),
        shells: () =>
            [...stores.keys()].filter((name) => name.includes("shell-v-")),
    };
}

const isRedirectToPage = (response: Response | undefined) =>
    response?.status === 302 &&
    response.headers.get("Location") === ORIGIN + PAGE;

test("a device with saved music opens its complete page offline", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    worker.server.isUp = false;
    const start = await worker.request("/library", "navigate");
    assert.equal(isRedirectToPage(start), true);
    const page = await worker.request(PAGE, "navigate");
    assert.match(await page!.text(), /page v1/);
    assert.match(
        page!.headers.get("Content-Security-Policy")!,
        /on-this-device/,
    );
    for (const path of deployment("v1").keys()) {
        const response = await worker.request(path);
        assert.equal(response?.status, 200, path);
    }
});

test("without saved music page loads stay with the browser", async () => {
    const worker = startWorker();
    await worker.send("DROP_DEVICE_SHELL");
    assert.equal(await worker.request("/library", "navigate"), undefined);
    assert.equal(
        await worker.request("/_next/static/chunks/main-v1.js"),
        undefined,
    );
});

test("the server answers page loads whenever it can", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    worker.server.files.set(PAGE, "fresh page");
    const page = await worker.request(PAGE, "navigate");
    assert.equal(await page!.text(), "fresh page");
    const missing = await worker.request("/unknown", "navigate");
    assert.equal(missing!.status, 404);
});

test("API requests are never answered from or stored in the page cache", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    worker.server.isUp = false;
    assert.equal(await worker.request("/api/auth/me"), undefined);
    assert.equal(await worker.request("/api/docs", "navigate"), undefined);
    const stored = worker
        .shells()
        .flatMap((name) => [...worker.stores.get(name)!.entries.keys()]);
    assert.equal(
        stored.some((path) => path.startsWith("/api")),
        false,
    );
});

test("a new deployment replaces the page only when it is complete", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    const [first] = worker.shells();
    await worker.send("KEEP_DEVICE_SHELL");
    assert.deepEqual(worker.shells(), [first]);

    for (const missing of [
        "/_next/static/chunks/main-v2.js",
        "/_next/static/chunks/lazy-v2.js",
        "/_next/static/media/font-v2.woff2",
    ]) {
        worker.server.files = deployment("v2");
        worker.server.files.delete(missing);
        const answer = await worker.ask("KEEP_DEVICE_SHELL");
        assert.equal(answer.ok, false, missing);
        assert.equal(answer.isReady, true);
        assert.deepEqual(worker.shells(), [first]);
    }

    worker.server.files = deployment("v2");
    assert.equal(await worker.send("KEEP_DEVICE_SHELL"), true);
    assert.equal(worker.shells().length, 1);
    assert.notEqual(worker.shells()[0], first);
    worker.server.isUp = false;
    await worker.request("/", "navigate");
    const page = await worker.request(PAGE, "navigate");
    assert.match(await page!.text(), /page v2/);
});

test("the page survives a worker update and a restart", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    worker.stores.set("soundspan-old", new FakeCache());
    await worker.activate();
    assert.equal(worker.stores.has("soundspan-old"), false);

    const restarted = startWorker(worker.stores);
    restarted.server.isUp = false;
    const start = await restarted.request("/", "navigate");
    assert.equal(isRedirectToPage(start), true);
    const page = await restarted.request(PAGE, "navigate");
    assert.match(await page!.text(), /page v1/);
});

test("removing the last file removes the page", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    await worker.send("DROP_DEVICE_SHELL");
    assert.deepEqual(worker.shells(), []);
    assert.equal(await worker.request(PAGE, "navigate"), undefined);
});

test("the worker says that it keeps artwork requests private", async () => {
    const answer = await startWorker().ask("GET_CAPABILITIES");
    // The worker's objects come from another realm.
    assert.equal(answer?.capabilities?.join(), "private-artwork");
});

test("artwork requests never leave a credential in the shared cache", async () => {
    const cover = "/api/library/cover-art/one";
    const worker = startWorker();
    worker.server.files.set(cover, "image");
    const authorized = { Authorization: "Bearer secret" };
    assert.equal(await worker.request(cover, "cors", authorized), undefined);

    const image = await worker.request(`${cover}?token=secret`, "no-cors");
    assert.equal(await image!.text(), "image");
    const images = worker.stores.get("soundspan-images-v3")!;
    assert.deepEqual([...images.entries.keys()], [cover]);
    assert.equal(images.credentials.size, 0);

    // An earlier worker stored the request together with its headers.
    const old = "/api/library/cover-art/old";
    images.entries.set(old, new Response("image"));
    images.credentials.add(old);
    await worker.activate();
    assert.deepEqual([...images.entries.keys()], [cover]);
});

test("a proxy without its server opens the saved page", async () => {
    const worker = startWorker();
    await worker.send("KEEP_DEVICE_SHELL");
    for (const status of [502, 503, 504]) {
        worker.server.failure = status;
        const start = await worker.request("/library", "navigate");
        assert.equal(isRedirectToPage(start), true, `HTTP ${status}`);
        const page = await worker.request(PAGE, "navigate");
        assert.match(await page!.text(), /page v1/);
        worker.server.failure = null;
        const next = await worker.request("/library", "navigate");
        assert.equal(isRedirectToPage(next), false);
    }
    for (const status of [401, 404, 500]) {
        worker.server.failure = status;
        const answer = await worker.request("/library", "navigate");
        assert.equal(answer?.status, status);
    }
});

test("a proxy failure stays visible without a saved page", async () => {
    const worker = startWorker();
    await worker.send("DROP_DEVICE_SHELL");
    worker.server.failure = 502;
    const answer = await worker.request("/library", "navigate");
    assert.equal(answer?.status ?? 502, 502);
    assert.equal(isRedirectToPage(answer), false);
});
