describe("scheduler claim Redis lifecycle", () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.resetModules();
    });

    it.each([
        { config: {}, opensAtImport: false },
        { config: { underJest: true }, opensAtImport: false },
        { config: { underJest: false }, opensAtImport: true },
    ])(
        "honors eager startup only with explicit runtime configuration $config",
        ({ config, opensAtImport }) => {
            jest.doMock("../../config", () => ({ config }));
            const Redis =
                jest.requireActual<typeof import("ioredis")>("ioredis").default;
            const connect = jest
                .spyOn(Redis.prototype, "connect")
                .mockResolvedValue();
            jest.requireActual("../schedulerClaim");
            expect(connect).toHaveBeenCalledTimes(opensAtImport ? 1 : 0);
        },
    );
});
