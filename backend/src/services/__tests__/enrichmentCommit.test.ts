import {
    commitEnrichmentChange,
    EnrichmentConflict,
} from "../enrichmentCommit";

const change = { key: "state", expected: "before", next: "next" };
describe("guarded enrichment commits", () => {
    it("reports a stale snapshot separately from a Redis failure", async () => {
        const client = { eval: jest.fn().mockResolvedValue(0) };
        await expect(
            commitEnrichmentChange(client, change),
        ).rejects.toBeInstanceOf(EnrichmentConflict);
    });

    it.each([{ key: "" }, { expected: "" }, { next: "" }])(
        "rejects ambiguous inputs without issuing a command",
        async (patch) => {
            const client = { eval: jest.fn().mockResolvedValue(1) };
            await expect(
                commitEnrichmentChange(client, { ...change, ...patch }),
            ).rejects.toThrow("Invalid enrichment snapshot");
            expect(client.eval).not.toHaveBeenCalled();
        },
    );

    it.each([null, undefined, "1", false, -1, 3])(
        "rejects conflicts and bad replies",
        async (reply) => {
            const evaluate = jest.fn().mockResolvedValue(reply);
            const client = { eval: evaluate };
            await expect(
                commitEnrichmentChange(client, change),
            ).rejects.toThrow();
            expect(evaluate).toHaveBeenCalledTimes(1);
        },
    );

    it.each([1, 2])(
        "accepts only applied and already-applied changes",
        async (reply) => {
            const client = { eval: jest.fn().mockResolvedValue(reply) };
            await expect(
                commitEnrichmentChange(client, change),
            ).resolves.toBeUndefined();
        },
    );

    it("propagates a lost reply to the bounded retry owner", async () => {
        const failure = new Error("Connection is closed");
        const client = { eval: jest.fn().mockRejectedValue(failure) };
        await expect(commitEnrichmentChange(client, change)).rejects.toBe(
            failure,
        );
        expect(client.eval).toHaveBeenCalledTimes(1);
    });
});
