describe("organizeSingles worker", () => {
    afterEach(() => {
        jest.resetModules();
        jest.clearAllMocks();
    });

    function loadOrganizeSingles(overrides?: {
        legacyJobs?: Array<{ id: string; subject: string }>;
        legacyJobsError?: Error;
    }) {
        const logger = {
            debug: jest.fn(),
            error: jest.fn(),
            warn: jest.fn(),
            child: jest.fn(),
        };
        logger.child.mockReturnValue(logger);
        const sessionLog = jest.fn();
        const prisma = {
            downloadJob: {
                findMany: jest.fn(async () => {
                    if (overrides?.legacyJobsError) {
                        throw overrides.legacyJobsError;
                    }
                    return overrides?.legacyJobs ?? [];
                }),
                update: jest.fn(async () => undefined),
            },
        };

        jest.doMock("../../utils/logger", () => ({ logger }));
        jest.doMock("../../utils/playlistLogger", () => ({ sessionLog }));
        jest.doMock("../../utils/db", () => ({ prisma }));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const module = require("../organizeSingles");
        return { module, logger, prisma, sessionLog };
    }

    it("marks legacy slskd jobs failed", async () => {
        const { module, prisma } = loadOrganizeSingles({
            legacyJobs: [{ id: "job-1", subject: "Legacy Album" }],
        });

        await module.organizeSingles();
        expect(prisma.downloadJob.update).toHaveBeenCalledWith({
            where: { id: "job-1" },
            data: {
                status: "failed",
                error: "SLSKD integration replaced with direct Soulseek connection",
                completedAt: expect.any(Date),
            },
        });
    });

    it("logs successful queue wrapper completion", async () => {
        const { module, logger } = loadOrganizeSingles();
        await module.queueOrganizeSingles();

        expect(logger.debug).toHaveBeenCalledWith("Organization complete");
    });

    it("swallows legacy cleanup lookup failures and logs warning", async () => {
        const { module, logger, sessionLog } = loadOrganizeSingles({
            legacyJobsError: new Error(
                "legacy lookup failed at /srv/music/private",
            ),
        });
        await module.organizeSingles();

        expect(sessionLog).toHaveBeenCalledWith(
            "ORGANIZE",
            "Failed to clean up legacy jobs (detail in server log)",
            "WARN",
        );
        expect(JSON.stringify(sessionLog.mock.calls)).not.toContain(
            "/srv/music/private",
        );
        expect(logger.warn).toHaveBeenCalledWith(
            "Failed to clean up legacy jobs",
            expect.any(Error),
        );
    });
});
