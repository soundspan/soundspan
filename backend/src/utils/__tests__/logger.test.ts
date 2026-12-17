import { format } from "node:util";

const originalEnv = { ...process.env };

describe("logger", () => {
    afterEach(() => {
        process.env = originalEnv;
        jest.resetModules();
        jest.restoreAllMocks();
    });

    function loadLoggerModule(options?: {
        logLevel?: string;
        nodeEnv?: string;
    }) {
        jest.resetModules();
        jest.restoreAllMocks();
        process.env = { ...originalEnv };

        if (options?.logLevel === undefined) {
            delete process.env.LOG_LEVEL;
        } else {
            process.env.LOG_LEVEL = options.logLevel;
        }

        if (options?.nodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = options.nodeEnv;
        }

        const consoleDebug = jest
            .spyOn(console, "debug")
            .mockImplementation(() => {});
        const consoleInfo = jest
            .spyOn(console, "info")
            .mockImplementation(() => {});
        const consoleWarn = jest
            .spyOn(console, "warn")
            .mockImplementation(() => {});
        const consoleError = jest
            .spyOn(console, "error")
            .mockImplementation(() => {});

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const loggerModule = require("../logger") as typeof import("../logger");

        return {
            logger: loggerModule.logger,
            createLogger: loggerModule.createLogger,
            withLogTiming: loggerModule.withLogTiming,
            logErrorWithContext: loggerModule.logErrorWithContext,
            consoleDebug,
            consoleInfo,
            consoleWarn,
            consoleError,
        };
    }

    it("gates logs based on LOG_LEVEL ordering", () => {
        const cases = [
            {
                level: "debug",
                expected: { debug: true, info: true, warn: true, error: true },
            },
            {
                level: "info",
                expected: { debug: false, info: true, warn: true, error: true },
            },
            {
                level: "warn",
                expected: {
                    debug: false,
                    info: false,
                    warn: true,
                    error: true,
                },
            },
            {
                level: "error",
                expected: {
                    debug: false,
                    info: false,
                    warn: false,
                    error: true,
                },
            },
            {
                level: "silent",
                expected: {
                    debug: false,
                    info: false,
                    warn: false,
                    error: false,
                },
            },
        ] as const;

        for (const scenario of cases) {
            const {
                logger,
                consoleDebug,
                consoleInfo,
                consoleWarn,
                consoleError,
            } = loadLoggerModule({ logLevel: scenario.level });

            logger.debug("debug call");
            logger.info("info call");
            logger.warn("warn call");
            logger.error("error call");

            expect(consoleDebug.mock.calls.length).toBe(
                scenario.expected.debug ? 1 : 0,
            );
            expect(consoleInfo.mock.calls.length).toBe(
                scenario.expected.info ? 1 : 0,
            );
            expect(consoleWarn.mock.calls.length).toBe(
                scenario.expected.warn ? 1 : 0,
            );
            expect(consoleError.mock.calls.length).toBe(
                scenario.expected.error ? 1 : 0,
            );
        }
    });

    it("uses production defaults when LOG_LEVEL is unset and NODE_ENV is production", () => {
        const { logger, consoleDebug, consoleInfo, consoleWarn, consoleError } =
            loadLoggerModule({ nodeEnv: "production" });

        logger.debug("debug call");
        logger.info("info call");
        logger.warn("warn call");
        logger.error("error call");

        expect(consoleDebug).not.toHaveBeenCalled();
        expect(consoleInfo).not.toHaveBeenCalled();
        expect(consoleWarn).toHaveBeenCalledWith("%s", "[WARN] warn call");
        expect(consoleError).toHaveBeenCalledWith("%s", "[ERROR] error call");
    });

    it("uses development defaults when LOG_LEVEL is unset and NODE_ENV is not production", () => {
        const { logger, consoleDebug, consoleInfo, consoleWarn, consoleError } =
            loadLoggerModule({ nodeEnv: "development" });

        logger.debug("debug call");
        logger.info("info call");
        logger.warn("warn call");
        logger.error("error call");

        expect(consoleDebug).toHaveBeenCalledWith("%s", "[DEBUG] debug call");
        expect(consoleInfo).toHaveBeenCalledWith("%s", "[INFO] info call");
        expect(consoleWarn).toHaveBeenCalledWith("%s", "[WARN] warn call");
        expect(consoleError).toHaveBeenCalledWith("%s", "[ERROR] error call");
    });

    it("uses the environment default and warns once when LOG_LEVEL is unknown", () => {
        const cases = [
            {
                logLevel: "noisy",
                nodeEnv: "production",
                expected: { debug: false, info: false },
            },
            {
                logLevel: "constructor",
                nodeEnv: "development",
                expected: { debug: true, info: true },
            },
        ] as const;

        for (const scenario of cases) {
            const {
                logger,
                consoleDebug,
                consoleInfo,
                consoleWarn,
                consoleError,
            } = loadLoggerModule({
                logLevel: scenario.logLevel,
                nodeEnv: scenario.nodeEnv,
            });

            expect(consoleWarn).toHaveBeenCalledTimes(1);
            expect(consoleWarn).toHaveBeenCalledWith(
                `Invalid LOG_LEVEL "${scenario.logLevel}"; falling back to "${scenario.expected.debug ? "debug" : "warn"}"`,
            );

            logger.debug("debug call");
            logger.info("info call");
            logger.warn("warn call");
            logger.error("error call");

            expect(consoleDebug.mock.calls.length).toBe(
                scenario.expected.debug ? 1 : 0,
            );
            expect(consoleInfo.mock.calls.length).toBe(
                scenario.expected.info ? 1 : 0,
            );
            expect(consoleWarn).toHaveBeenCalledTimes(2);
            expect(consoleWarn).toHaveBeenLastCalledWith(
                "%s",
                "[WARN] warn call",
            );
            expect(consoleError).toHaveBeenCalledWith(
                "%s",
                "[ERROR] error call",
            );
        }
    });

    it("forwards message and variadic arguments unchanged", () => {
        const { logger, consoleDebug, consoleInfo, consoleWarn, consoleError } =
            loadLoggerModule({ logLevel: "debug" });

        const context = { trace: "abc" };
        const payload = ["x", 7];

        logger.debug("starting", context, payload);
        logger.info("running", 1, "two", context);
        logger.warn("almost", payload);
        logger.error("failed", new Error("nope"));

        expect(consoleDebug).toHaveBeenCalledWith(
            "%s",
            "[DEBUG] starting",
            context,
            payload,
        );
        expect(consoleInfo).toHaveBeenCalledWith(
            "%s",
            "[INFO] running",
            1,
            "two",
            context,
        );
        expect(consoleWarn).toHaveBeenCalledWith(
            "%s",
            "[WARN] almost",
            payload,
        );
        expect(consoleError).toHaveBeenCalledWith("%s", "[ERROR] failed", {
            name: "Error",
            message: "nope",
            stack: expect.any(String),
        });
    });

    it("logs percent placeholders literally without consuming following arguments", () => {
        const { logger, consoleInfo } = loadLoggerModule({ logLevel: "info" });
        const rendered: string[] = [];
        consoleInfo.mockImplementation((...args: unknown[]) => {
            rendered.push(format(...args));
        });

        logger.info("requested %s track", "following-argument");

        expect(rendered).toEqual([
            "[INFO] requested %s track following-argument",
        ]);
    });

    it("creates scoped child loggers with dotted scope names", () => {
        const { createLogger, consoleInfo } = loadLoggerModule({
            logLevel: "info",
        });

        const base = createLogger("Worker");
        const child = base.child("Scan");

        child.info("started", { jobId: "42" });

        expect(consoleInfo).toHaveBeenCalledWith(
            "%s",
            "[INFO] [Worker.Scan] started",
            { jobId: "42" },
        );
    });

    it("withLogTiming records start and completion duration", async () => {
        const { logger, withLogTiming, consoleDebug } = loadLoggerModule({
            logLevel: "debug",
        });

        const result = await withLogTiming(
            logger,
            "refresh-cache",
            async () => "ok",
            { cacheKey: "abc" },
        );

        expect(result).toBe("ok");
        expect(consoleDebug).toHaveBeenCalledTimes(2);
        expect(consoleDebug.mock.calls[0][0]).toBe("%s");
        expect(consoleDebug.mock.calls[0][1]).toBe(
            "[DEBUG] refresh-cache started",
        );
        expect(consoleDebug.mock.calls[0][2]).toEqual({ cacheKey: "abc" });
        expect(consoleDebug.mock.calls[1][0]).toBe("%s");
        expect(consoleDebug.mock.calls[1][1]).toBe(
            "[DEBUG] refresh-cache completed",
        );
        expect(consoleDebug.mock.calls[1][2]).toMatchObject({
            cacheKey: "abc",
        });
        expect(typeof consoleDebug.mock.calls[1][2].durationMs).toBe("number");
    });

    it("withLogTiming records failure context and rethrows", async () => {
        const { logger, withLogTiming, consoleError } = loadLoggerModule({
            logLevel: "debug",
        });

        await expect(
            withLogTiming(
                logger,
                "refresh-cache",
                async () => {
                    throw new Error("boom");
                },
                { cacheKey: "abc" },
            ),
        ).rejects.toThrow("boom");

        expect(consoleError).toHaveBeenCalledTimes(1);
        expect(consoleError.mock.calls[0][0]).toBe("%s");
        expect(consoleError.mock.calls[0][1]).toBe(
            "[ERROR] refresh-cache failed",
        );
        expect(consoleError.mock.calls[0][2]).toMatchObject({
            cacheKey: "abc",
        });
        expect(consoleError.mock.calls[0][2].error).toMatchObject({
            message: "boom",
            name: "Error",
        });
    });

    it("drops invocation fields from a serialized initialization error", () => {
        const { logger, consoleError } = loadLoggerModule();
        const name = "PrismaClientInitializationError";
        const failure = {
            name,
            errorCode: "P1001",
            message:
                "Invalid `prisma.user.create()` invocation:\n\n{ password: private-invocation }\n\nUnique   constraint failed",
        };
        logger.error("Connection failed", failure, { failure });
        logger.error("Connection failed", { failure });
        expect(consoleError.mock.calls[0]?.[2]).toEqual({
            name,
            code: "P1001",
            message: "Unique constraint failed",
        });
        expect(
            JSON.stringify(consoleError.mock.calls).includes(
                "private-invocation",
            ),
        ).toBe(false);
        expect(consoleError.mock.calls[1]?.[2]).toEqual({
            failure: {
                name,
                code: "P1001",
                message: "Unique constraint failed",
            },
        });
    });

    it.each([
        "PrismaClientValidationError",
        "PrismaClientKnownRequestError",
        "PrismaClientUnknownRequestError",
        "PrismaClientInitializationError",
        "PrismaClientRustPanicError",
    ])("keeps %s argument dumps out of shared error logs", (name) => {
        const { logger, consoleError } = loadLoggerModule({
            logLevel: "debug",
        });
        const failure = Object.assign(
            new Error(
                "Invalid `prisma.user.create()` invocation:\n\n{ password: private-argument }\n\nUnique   constraint failed",
            ),
            {
                name,
                code: "P2002",
                meta: { query: "private-query" },
            },
        );
        logger.error("Query failed", failure);
        logger.child("Worker").error("Write failed", { error: failure });
        const output = JSON.stringify(consoleError.mock.calls);
        expect(output.includes("private-")).toBe(false);
        expect(output).toContain("P2002");
        expect(output).toContain("Unique constraint failed");
        expect(output).toContain(name);
    });

    it("rejects arbitrary text in a database error code", () => {
        const { logger, consoleError } = loadLoggerModule();
        logger.error(
            "Query failed",
            Object.assign(
                new Error(
                    "Invalid `prisma.user.create()` invocation:\n\n{ password: private-message }\n\nUnique   constraint failed",
                ),
                {
                    name: "PrismaClientKnownRequestError",
                    code: "P2002-private-code",
                },
            ),
        );
        expect(
            JSON.stringify(consoleError.mock.calls).includes("private-"),
        ).toBe(false);
    });

    it("logErrorWithContext merges explicit context with error payload", () => {
        const { logger, logErrorWithContext, consoleError } = loadLoggerModule({
            logLevel: "error",
        });

        logErrorWithContext(logger, "job failed", new Error("nope"), {
            jobId: "job-1",
        });

        expect(consoleError).toHaveBeenCalledWith("%s", "[ERROR] job failed", {
            jobId: "job-1",
            error: expect.objectContaining({
                message: "nope",
                name: "Error",
            }),
        });
    });
});
