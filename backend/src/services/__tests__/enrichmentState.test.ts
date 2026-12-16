const originalEnv = process.env;

afterEach(() => {
    process.env = originalEnv;
    jest.useRealTimers();
    jest.resetModules();
    jest.clearAllMocks();
});

function createStateClient() {
    let stored: string | null = null;
    const commands: string[] = [];
    async function apply(
        _script: string,
        keyCount: number,
        _key: string,
        ...args: string[]
    ) {
        const [expected, next, command, first, second] = args.slice(
            keyCount - 1,
        );
        if ((stored ?? "") === next) return 2;
        if ((stored ?? "") !== expected) return 0;
        stored = next || null;
        if (command)
            commands.push(first + " " + command, second + " " + command);
        return 1;
    }
    return {
        get: jest.fn(async () => stored),
        eval: jest.fn(apply),
        apply,
        commands,
        disconnect: jest.fn(),
        quit: jest.fn(async () => "OK"),
        __setRaw(raw: string | null) {
            stored = raw;
        },
    };
}

function createPublisherClient(state = createStateClient()) {
    return {
        get: state.get,
        eval: jest.fn(state.apply),
        disconnect: jest.fn(),
        quit: jest.fn(async () => "OK"),
    };
}

function loadService(options?: {
    stateClient?: ReturnType<typeof createStateClient>;
    publisherClient?: ReturnType<typeof createPublisherClient>;
    extraClients?: Array<Record<string, unknown>>;
}) {
    process.env = { ...originalEnv };

    const stateClient = options?.stateClient ?? createStateClient();
    const publisherClient =
        options?.publisherClient ?? createPublisherClient(stateClient);
    const extraClients = options?.extraClients ?? [];

    const clients = [stateClient, publisherClient, ...extraClients];
    const createIORedisClient = jest.fn(() => {
        if (clients.length > 0) {
            return clients.shift();
        }
        return createPublisherClient();
    });

    const logger = {
        debug: jest.fn(),
        warn: jest.fn(),
    };

    Object.assign(logger, { child: jest.fn(() => logger) });

    jest.doMock("../../utils/ioredis", () => ({
        createIORedisClient,
    }));
    jest.doMock("../../utils/logger", () => ({
        logger,
    }));
    jest.doMock("ioredis", () => ({
        __esModule: true,
        default: jest.fn(),
    }));

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { enrichmentStateService } = require("../enrichmentState");

    return {
        enrichmentStateService,
        stateClient,
        publisherClient,
        logger,
        createIORedisClient,
    };
}

describe("enrichment controls and client recovery", () => {
    it("initializes, pauses, resumes, stops, and clears enrichment state", async () => {
        const { enrichmentStateService, stateClient, publisherClient } =
            loadService();

        const initialized = await enrichmentStateService.initializeState();
        expect(initialized.status).toBe("running");

        const paused = await enrichmentStateService.pause();
        expect(paused.status).toBe("paused");

        const resumed = await enrichmentStateService.resume();
        expect(resumed.status).toBe("running");

        const stopped = await enrichmentStateService.stop();
        expect(stopped.status).toBe("stopping");

        await enrichmentStateService.clear();
        await expect(enrichmentStateService.getState()).resolves.toBeNull();

        expect(stateClient.eval).toHaveBeenCalledTimes(2);
        expect(publisherClient.eval).toHaveBeenCalledTimes(3);
        expect(stateClient.commands).toEqual([
            "enrichment:control pause",
            "audio:analysis:control pause",
            "enrichment:control resume",
            "audio:analysis:control resume",
            "enrichment:control stop",
            "audio:analysis:control stop",
        ]);
    });

    it("confirms an applied command after a lost reply without resending", async () => {
        const stateClient = createStateClient();
        const failingPublisher = createPublisherClient();
        failingPublisher.eval.mockImplementationOnce(async (...args) => {
            await stateClient.apply(...args);
            throw new Error("Connection is closed.");
        });

        const replacementPublisher = createPublisherClient(stateClient);

        const { enrichmentStateService, logger, createIORedisClient } =
            loadService({
                stateClient,
                publisherClient: failingPublisher,
                extraClients: [replacementPublisher],
            });

        await enrichmentStateService.initializeState();
        await expect(enrichmentStateService.pause()).resolves.toEqual(
            expect.objectContaining({ status: "paused" }),
        );

        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "pause publish failed due to Redis connection closure",
            ),
            { reason: "closed", attempt: 1 },
        );
        // state + publisher + recreated publisher
        expect(createIORedisClient).toHaveBeenCalledTimes(3);
        expect(replacementPublisher.eval).not.toHaveBeenCalled();
        expect(stateClient.commands).toEqual([
            "enrichment:control pause",
            "audio:analysis:control pause",
        ]);
    });

    it("retries state reads after connection-closed errors and recreates state client", async () => {
        const failingState = createStateClient();
        failingState.get.mockRejectedValueOnce(
            new Error("Connection is closed."),
        );
        failingState.disconnect.mockImplementationOnce(() => {
            throw new Error("disconnect failed");
        });

        const replacementState = createStateClient();
        replacementState.__setRaw(
            JSON.stringify({
                status: "running",
                currentPhase: "artists",
                lastActivity: new Date().toISOString(),
                artists: { total: 1, completed: 0, failed: 0 },
                tracks: { total: 1, completed: 0, failed: 0 },
                audio: { total: 1, completed: 0, failed: 0, processing: 0 },
            }),
        );
        const publisher = createPublisherClient();

        const { enrichmentStateService, logger, createIORedisClient } =
            loadService({
                stateClient: failingState,
                publisherClient: publisher,
                extraClients: [replacementState],
            });

        await expect(enrichmentStateService.getState()).resolves.toEqual(
            expect.objectContaining({ status: "running" }),
        );
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
                "getState failed due to Redis connection closure",
            ),
            { reason: "closed", attempt: 1 },
        );
        expect(createIORedisClient).toHaveBeenCalledTimes(3);
        expect(replacementState.get).toHaveBeenCalledTimes(1);
    });

    it("reuses a healthy replacement after two reads fail on one client", async () => {
        jest.useFakeTimers();
        const failing = createStateClient();
        failing.get.mockRejectedValue(
            new Error("Connection is closed private-test-marker"),
        );
        const replacement = createStateClient();
        const {
            enrichmentStateService: service,
            createIORedisClient,
            logger,
        } = loadService({
            stateClient: failing,
            extraClients: [replacement, createStateClient()],
        });
        const both = Promise.all([service.getState(), service.getState()]);
        await jest.advanceTimersByTimeAsync(250);
        await expect(both).resolves.toEqual([null, null]);
        expect(failing.disconnect).toHaveBeenCalledTimes(1);
        expect(createIORedisClient).toHaveBeenCalledTimes(3);
        expect(replacement.get).toHaveBeenCalledTimes(2);
        expect(replacement.disconnect).not.toHaveBeenCalled();
        expect(
            logger.warn.mock.calls
                .flat()
                .some((value) => String(value).includes("private-test-marker")),
        ).toBe(false);
    });

    it.each([true, false])(
        "a lost acknowledgement cannot replay a pause after a later stop (applied %s)",
        async (applied) => {
            jest.useFakeTimers();
            const stateClient = createStateClient();
            const publisher = createPublisherClient(stateClient);
            const replacement = createPublisherClient(stateClient);
            const { enrichmentStateService: service, createIORedisClient } =
                loadService({
                    stateClient,
                    publisherClient: publisher,
                    extraClients: [replacement],
                });
            await service.initializeState();
            publisher.eval.mockImplementationOnce(async (...args) => {
                if (applied) await stateClient.apply(...args);
                throw new Error("Connection is closed.");
            });
            const result = Promise.allSettled([service.pause()]);
            await jest.advanceTimersByTimeAsync(0);
            await service.stop();
            await jest.advanceTimersByTimeAsync(250);
            expect((await result)[0].status).toBe("rejected");
            expect((await service.getState()).status).toBe("stopping");
            expect(createIORedisClient).toHaveBeenCalledTimes(3);
            expect(stateClient.commands.slice(-2)).toEqual([
                "enrichment:control stop",
                "audio:analysis:control stop",
            ]);
            expect(stateClient.commands).toHaveLength(applied ? 4 : 2);
            expect(replacement.eval).toHaveBeenCalledTimes(1);
        },
    );

    it("does not retry a socket code outside the recognized closure policy", async () => {
        const {
            enrichmentStateService: service,
            publisherClient,
            createIORedisClient,
        } = loadService();
        await service.initializeState();
        const problem = Object.assign(new Error("socket closed unexpectedly"), {
            code: "ECONNRESET",
        });
        publisherClient.eval.mockRejectedValueOnce(problem);
        await expect(service.pause()).rejects.toThrow(
            "Could not commit enrichment state",
        );
        await service.stop();
        expect((await service.getState()).status).toBe("stopping");
        expect(createIORedisClient).toHaveBeenCalledTimes(2);
    });
});

describe("enrichment progress and revision conflicts", () => {
    it("does not skip parallel artist and track work when one display name wins", async () => {
        const { enrichmentStateService: service } = loadService();
        await service.initializeState();
        const updates = Array.from({ length: 12 }, (_, n) =>
            service.updateState({ artists: { current: "name" + n } }),
        );
        const results = await Promise.all(updates);
        const latest = await service.getState();
        expect(latest.artists.current).toMatch(/^name/);
        expect(results).toHaveLength(12);
        expect(results.every((r) => r.status === "running")).toBe(true);
    });

    it("rejects a progress update after a concurrent control", async () => {
        const { enrichmentStateService: service, stateClient } = loadService();
        await service.initializeState();
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await service.stop();
            return stateClient.apply(...args);
        });
        await expect(
            service.updateState({ artists: { current: "title" } }),
        ).rejects.toThrow("Enrichment state changed during update");
        expect((await service.getState()).status).toBe("stopping");
    });

    it("keeps a pause or a stop ahead of a new worker phase", async () => {
        const { enrichmentStateService: service } = loadService();
        await service.initializeState();
        await service.pause();
        const phase = { status: "running", currentPhase: "tracks" };
        await expect(service.updateState(phase)).rejects.toThrow(
            "Enrichment state changed during update",
        );
        expect(await service.acknowledgeStop()).toBe(false);
        expect((await service.getState()).status).toBe("paused");
        await service.stop();
        await expect(service.updateState(phase)).rejects.toThrow(
            "Enrichment state changed during update",
        );
        expect(await service.acknowledgeStop()).toBe(true);
        expect(await service.getState()).toMatchObject({
            status: "idle",
            currentPhase: null,
        });
        expect(await service.acknowledgeStop()).toBe(false);
    });

    it.each(["pause", "stop"] as const)(
        "rejects a completion after a %s has already won",
        async (command) => {
            const { enrichmentStateService: service } = loadService();
            await service.initializeState();
            const control = await service[command]();
            await expect(
                service.updateState({ status: "idle", currentPhase: null }),
            ).rejects.toThrow("Enrichment state changed during update");
            expect(await service.getState()).toEqual(control);
            expect(await service.acknowledgeStop()).toBe(command === "stop");
            expect((await service.getState()).status).toBe(
                command === "stop" ? "idle" : "paused",
            );
        },
    );

    it("cannot acknowledge a stop against a replacement cycle", async () => {
        const { enrichmentStateService: service, stateClient } = loadService();
        await service.initializeState();
        await service.stop();
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await service.initializeState();
            return stateClient.apply(...args);
        });
        await expect(service.acknowledgeStop()).rejects.toThrow(
            "Enrichment state changed during update",
        );
        expect((await service.getState()).status).toBe("running");
    });

    it("does not resurrect a cleared initialization after an ambiguous acknowledgement", async () => {
        jest.useFakeTimers();
        const stateClient = createStateClient();
        const replacement = {
            ...stateClient,
            eval: jest.fn(stateClient.apply),
        };
        const { enrichmentStateService: service } = loadService({
            stateClient,
            extraClients: [replacement],
        });
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await stateClient.apply(...args);
            throw new Error("Connection is closed.");
        });
        const result = Promise.allSettled([service.initializeState()]);
        await jest.advanceTimersByTimeAsync(0);
        await service.pause();
        await service.clear();
        await jest.advanceTimersByTimeAsync(250);
        expect(await service.getState()).toBeNull();
        expect((await result)[0].status).toBe("rejected");
        expect(replacement.eval).toHaveBeenCalledTimes(1);
    });

    it("does not replay a pause after stop and restart in the same millisecond", async () => {
        jest.useFakeTimers();
        const stateClient = createStateClient();
        const publisher = createPublisherClient(stateClient);
        const replacement = createPublisherClient(stateClient);
        const { enrichmentStateService: service } = loadService({
            stateClient,
            publisherClient: publisher,
            extraClients: [replacement],
        });
        await service.initializeState();
        publisher.eval.mockImplementationOnce(async (...args) => {
            await stateClient.apply(...args);
            throw new Error("Connection is closed.");
        });
        const result = Promise.allSettled([service.pause()]);
        await jest.advanceTimersByTimeAsync(0);
        await service.stop();
        const next = await service.initializeState();
        await jest.advanceTimersByTimeAsync(250);
        expect(await service.getState()).toEqual(next);
        expect((await result)[0].status).toBe("rejected");
        expect(replacement.eval).toHaveBeenCalledTimes(1);
    });

    it("distinguishes an in-flight clear from a replacement cycle with identical timestamps", async () => {
        jest.useFakeTimers();
        const { stateClient, enrichmentStateService: service } = loadService();
        const first = await service.initializeState();
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await service.initializeState();
            return stateClient.apply(...args);
        });
        await expect(service.clear()).rejects.toThrow(
            "Enrichment state changed during update",
        );
        expect(await service.getState()).toEqual(first);
        expect(Object.keys(first)).not.toContain("revision");
    });
});

describe("enrichment confirmation and shutdown", () => {
    it("uses readback after a command timeout or a reconnect", async () => {
        jest.useFakeTimers();
        const stateClient = createStateClient();
        const second = createStateClient();
        second.get.mockRejectedValueOnce(new Error("Connection is closed."));
        const third = { ...stateClient, eval: jest.fn(stateClient.apply) };
        const { enrichmentStateService: service } = loadService({
            stateClient,
            extraClients: [second, third],
        });
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await stateClient.apply(...args);
            throw new Error("Command timed out");
        });
        const pending = Promise.allSettled([service.initializeState()]);
        await jest.advanceTimersByTimeAsync(750);
        expect((await pending)[0].status).toBe("fulfilled");
        expect(second.eval).not.toHaveBeenCalled();
        expect(third.eval).not.toHaveBeenCalled();
        expect((await service.getState()).status).toBe("running");
    });

    it("rejects an unconfirmed write instead of replaying it on a fresh connection", async () => {
        jest.useFakeTimers();
        const stateClient = createStateClient();
        const replacement = {
            ...stateClient,
            eval: jest.fn(stateClient.apply),
        };
        const { enrichmentStateService: service, createIORedisClient } =
            loadService({ stateClient, extraClients: [replacement] });
        const failure = Object.assign(new Error("lost reply"), {
            name: "MaxRetriesPerRequestError",
        });
        stateClient.eval.mockRejectedValueOnce(failure);
        const pending = Promise.allSettled([service.initializeState()]);
        await jest.advanceTimersByTimeAsync(250);
        expect((await pending)[0].status).toBe("rejected");
        expect(replacement.eval).not.toHaveBeenCalled();
        expect(createIORedisClient).toHaveBeenCalledTimes(3);
        for (const name of ["enrichment-state", "enrichment-publisher"]) {
            expect(createIORedisClient).toHaveBeenCalledWith(
                name,
                expect.objectContaining({
                    autoResendUnfulfilledCommands: false,
                    maxRetriesPerRequest: 0,
                    commandTimeout: 10000,
                }),
            );
        }
    });

    it("does not treat a lost reply to an older clear as a request to erase a new cycle", async () => {
        jest.useFakeTimers();
        const stateClient = createStateClient();
        const replacement = {
            ...stateClient,
            eval: jest.fn(stateClient.apply),
        };
        const { enrichmentStateService: service } = loadService({
            stateClient,
            extraClients: [replacement],
        });
        await service.initializeState();
        stateClient.eval.mockImplementationOnce(async (...args) => {
            await stateClient.apply(...args);
            throw new Error("Connection is closed.");
        });
        const result = Promise.allSettled([service.clear()]);
        await jest.advanceTimersByTimeAsync(0);
        const next = await service.initializeState();
        await jest.advanceTimersByTimeAsync(250);
        expect((await result)[0].status).toBe("rejected");
        expect(await service.getState()).toEqual(next);
    });

    it.each(["", "test-private-marker", '{"status":"idle"}'])(
        "repairs an invalid snapshot only at claimed startup (%s)",
        async (raw) => {
            const {
                enrichmentStateService: service,
                stateClient,
                logger,
            } = loadService();
            stateClient.__setRaw(raw);
            await expect(service.initializeState()).rejects.toThrow(
                "Invalid enrichment state",
            );
            await expect(service.clear()).rejects.toThrow(
                "Invalid enrichment state",
            );
            await service.initializeState({
                key: "claim",
                token: "test-token",
            });
            expect((await service.getState()).status).toBe("running");
            expect(logger.warn.mock.calls).toEqual([
                ["Replaced invalid enrichment state at worker startup"],
            ]);
        },
    );

    it("keeps healthy startup on the ordinary single-key state update", async () => {
        const { enrichmentStateService: service, stateClient } = loadService();
        await service.initializeState({ key: "claim", token: "worker" });
        expect(stateClient.eval.mock.calls[0][1]).toBe(1);
        expect((await service.getState()).status).toBe("running");
    });

    it.each(["pause", "stop"])(
        "preserves a stored %s at startup",
        async (command) => {
            const { enrichmentStateService: service } = loadService();
            await service.initializeState();
            const controlled = await service[command]();
            await service.initializeState({ key: "claim", token: "worker" });
            expect(await service.getState()).toEqual(controlled);
        },
    );

    it.each(["pause", "stop"])(
        "rejects startup when %s lands between read and write",
        async (command) => {
            const { enrichmentStateService: service, stateClient } =
                loadService();
            await service.initializeState();
            stateClient.eval.mockImplementationOnce(async (...args) => {
                await service[command]();
                return stateClient.apply(...args);
            });
            await expect(
                service.initializeState({ key: "claim", token: "worker" }),
            ).rejects.toThrow("Enrichment state changed");
            expect((await service.getState()).status).toBe(
                command === "pause" ? "paused" : "stopping",
            );
        },
    );

    it("fails closed on malformed stored state even when a command is requested", async () => {
        const {
            enrichmentStateService: service,
            stateClient,
            publisherClient,
        } = loadService();
        stateClient.__setRaw("test-private-marker");
        await expect(service.pause()).rejects.toThrow(
            /^Invalid enrichment state$/,
        );
        expect(publisherClient.eval).not.toHaveBeenCalled();
        expect(stateClient.eval).not.toHaveBeenCalled();
    });

    it("keeps write payloads out of terminal Redis errors", async () => {
        const { enrichmentStateService: service, stateClient } = loadService();
        const failure = Object.assign(new Error("private-test-marker"), {
            command: { args: ["private-test-marker"] },
        });
        stateClient.eval.mockRejectedValueOnce(failure);
        await expect(service.initializeState()).rejects.toThrow(
            /^Could not commit enrichment state$/,
        );
        expect(stateClient.eval).toHaveBeenCalledTimes(1);
    });

    it("stops after three tries with bounded delays and the original failure", async () => {
        jest.useFakeTimers();
        const clients = [
            createStateClient(),
            createStateClient(),
            createStateClient(),
        ];
        const failure = new Error("read EPIPE");
        for (const client of clients) client.get.mockRejectedValue(failure);
        const { enrichmentStateService: service, createIORedisClient } =
            loadService({
                stateClient: clients[0],
                extraClients: clients.slice(1),
            });
        const failed = expect(service.getState()).rejects.toBe(failure);
        await jest.advanceTimersByTimeAsync(249);
        expect(clients[1].get).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(500);
        expect(clients[1].get).toHaveBeenCalledTimes(1);
        expect(clients[2].get).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await failed;
        expect(createIORedisClient).toHaveBeenCalledTimes(4);
        expect(jest.getTimerCount()).toBe(0);
    });

    it("a pending read cannot recreate either client during shutdown", async () => {
        jest.useFakeTimers();
        let fail!: (error: Error) => void;
        const stateClient = createStateClient();
        stateClient.get.mockReturnValueOnce(
            new Promise((_, reject) => {
                fail = reject;
            }),
        );
        const {
            enrichmentStateService: service,
            createIORedisClient,
            publisherClient,
        } = loadService({
            stateClient,
            extraClients: [createStateClient()],
        });
        const pending = service.getState();
        await Promise.all([service.disconnect(), service.disconnect()]);
        fail(new Error("Connection is closed"));
        const settled = Promise.allSettled([pending]);
        await jest.advanceTimersByTimeAsync(800);
        expect((await settled)[0].status).toBe("rejected");
        expect(createIORedisClient).toHaveBeenCalledTimes(2);
        expect(stateClient.quit).toHaveBeenCalledTimes(1);
        expect(publisherClient.quit).toHaveBeenCalledTimes(1);
    });

    it("bounds both quit calls and force-closes a stuck publisher", async () => {
        jest.useFakeTimers();
        const {
            enrichmentStateService: service,
            stateClient,
            publisherClient,
        } = loadService();
        publisherClient.quit.mockReturnValueOnce(new Promise(() => {}));
        const result = expect(service.disconnect()).rejects.toThrow(
            "Enrichment Redis shutdown failed",
        );
        await jest.advanceTimersByTimeAsync(10_000);
        expect(publisherClient.disconnect).toHaveBeenCalledTimes(1);
        expect(stateClient.disconnect).not.toHaveBeenCalled();
        await result;
        expect(jest.getTimerCount()).toBe(0);
    });

    it("disconnects sockets after a failed quit without leaking the raw failure", async () => {
        const {
            enrichmentStateService: service,
            stateClient,
            publisherClient,
        } = loadService();
        stateClient.quit.mockRejectedValueOnce(
            new Error("private-test-marker"),
        );
        await expect(service.disconnect()).rejects.toThrow(
            "Enrichment Redis shutdown failed",
        );
        expect(stateClient.disconnect).toHaveBeenCalledTimes(1);
        expect(publisherClient.quit).toHaveBeenCalledTimes(1);
        expect(publisherClient.disconnect).not.toHaveBeenCalled();
    });

    it("does not retry non-retryable state errors", async () => {
        const failingState = createStateClient();
        failingState.get.mockRejectedValueOnce(new Error("permission denied"));
        const publisher = createPublisherClient();
        const { enrichmentStateService, logger, createIORedisClient } =
            loadService({
                stateClient: failingState,
                publisherClient: publisher,
            });

        await expect(enrichmentStateService.getState()).rejects.toThrow(
            "permission denied",
        );
        expect(logger.warn).not.toHaveBeenCalled();
        expect(createIORedisClient).toHaveBeenCalledTimes(2);
    });

    it("does not retry non-retryable publisher errors", async () => {
        const stateClient = createStateClient();
        const failingPublisher = createPublisherClient();
        failingPublisher.eval.mockRejectedValueOnce(
            new Error("publisher forbidden"),
        );

        const { enrichmentStateService, logger, createIORedisClient } =
            loadService({
                stateClient,
                publisherClient: failingPublisher,
            });

        await enrichmentStateService.initializeState();
        await expect(enrichmentStateService.pause()).rejects.toThrow(
            "Could not commit enrichment state",
        );
        expect(logger.warn).not.toHaveBeenCalled();
        expect(createIORedisClient).toHaveBeenCalledTimes(2);
    });

    it("detects hangs and disconnects clients cleanly", async () => {
        const { enrichmentStateService, stateClient, publisherClient } =
            loadService();
        const stale = new Date(Date.now() - 16 * 60 * 1000).toISOString();

        stateClient.__setRaw(
            JSON.stringify({
                status: "running",
                currentPhase: "artists",
                lastActivity: stale,
                artists: { total: 1, completed: 0, failed: 0 },
                tracks: { total: 1, completed: 0, failed: 0 },
                audio: { total: 1, completed: 0, failed: 0, processing: 0 },
            }),
        );

        await expect(enrichmentStateService.isRunning()).resolves.toBe(true);
        await expect(enrichmentStateService.isPaused()).resolves.toBe(false);
        await expect(enrichmentStateService.detectHang()).resolves.toBe(true);

        await enrichmentStateService.disconnect();
        expect(stateClient.quit).toHaveBeenCalledTimes(1);
        expect(publisherClient.quit).toHaveBeenCalledTimes(1);
    });

    it("rejects resume when state is not paused or running", async () => {
        const { enrichmentStateService, stateClient } = loadService();
        stateClient.__setRaw(
            JSON.stringify({
                status: "stopping",
                currentPhase: "artists",
                lastActivity: new Date().toISOString(),
                artists: { total: 1, completed: 0, failed: 0 },
                tracks: { total: 1, completed: 0, failed: 0 },
                audio: { total: 1, completed: 0, failed: 0, processing: 0 },
            }),
        );

        await expect(enrichmentStateService.resume()).rejects.toThrow(
            "Cannot resume enrichment in stopping state",
        );
    });

    it("returns false from hang detection when state is missing or not running", async () => {
        const { enrichmentStateService, stateClient } = loadService();
        stateClient.__setRaw(null);
        await expect(enrichmentStateService.detectHang()).resolves.toBe(false);

        stateClient.__setRaw(
            JSON.stringify({
                status: "paused",
                currentPhase: "artists",
                lastActivity: new Date().toISOString(),
                artists: { total: 1, completed: 0, failed: 0 },
                tracks: { total: 1, completed: 0, failed: 0 },
                audio: { total: 1, completed: 0, failed: 0, processing: 0 },
            }),
        );
        await expect(enrichmentStateService.detectHang()).resolves.toBe(false);
    });
});
