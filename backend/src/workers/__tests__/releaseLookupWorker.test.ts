import { EventEmitter } from "node:events";

const mockProcess = jest.fn();
const mockLogError = jest.fn();
const mockQueue = Object.assign(new EventEmitter(), {
    process: jest.fn(),
    close: jest.fn(),
});
jest.mock("../queues", () => ({ releaseLookupQueue: mockQueue }));
jest.mock("../../services/listenerDiscovery/releaseLookupJobs", () => ({
    RELEASE_LOOKUP_JOB_NAME: "release-lookup",
}));
jest.mock("../processors/releaseLookupProcessor", () => ({
    processReleaseLookup: mockProcess,
}));
jest.mock("../../utils/logger", () => ({
    logger: { child: () => ({ error: mockLogError }) },
}));

import {
    startReleaseLookupWorker,
    stopReleaseLookupWorker,
} from "../releaseLookupWorker";

describe("release lookup worker", () => {
    it("runs one lookup at a time and reports failures", async () => {
        const record = jest.fn();
        startReleaseLookupWorker(record);
        const [name, concurrency, run] = mockQueue.process.mock.calls[0];
        expect([name, concurrency]).toEqual(["release-lookup", 1]);
        const job = { data: { userId: "alice" } };
        // Bull passes a second argument that must not reach the processor.
        await run(job, "done");
        expect(mockProcess).toHaveBeenCalledWith(job);
        const error = new Error("database down");
        mockQueue.emit("failed", job, error);
        expect(record).toHaveBeenCalledWith("release-lookup", "failed", job);
        expect(mockLogError).toHaveBeenCalledWith(
            "Release lookup failed",
            error,
        );
    });

    it("does not hold up a shutdown for the active lookup", async () => {
        await stopReleaseLookupWorker();
        expect(mockQueue.close).toHaveBeenCalledWith(true);
        expect(mockQueue.listenerCount("failed")).toBe(0);
    });
});
