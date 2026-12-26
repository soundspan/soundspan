import { requestCoalescedLibraryScan } from "../../../services/coalescedLibraryScan";
import {
    admitLibraryMaintenance,
    releaseLibraryMaintenanceAdmission,
} from "../../../services/libraryMaintenance";
import { getSystemSettings } from "../../../utils/systemSettings";
import { processLibraryAutoSync } from "../libraryAutoSyncProcessor";

jest.mock("../../../services/coalescedLibraryScan", () => ({
    requestCoalescedLibraryScan: jest.fn(),
}));
jest.mock("../../../services/libraryMaintenance", () => ({
    admitLibraryMaintenance: jest.fn(),
    releaseLibraryMaintenanceAdmission: jest.fn(),
}));
jest.mock("../../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

const settings = getSystemSettings as jest.Mock;
const admit = admitLibraryMaintenance as jest.Mock;
const release = releaseLibraryMaintenanceAdmission as jest.Mock;
const requestScan = requestCoalescedLibraryScan as jest.Mock;
const admission = { admitted: true, claimToken: "claim" };

describe("library auto sync", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        settings.mockResolvedValue({ autoSync: true });
        admit.mockResolvedValue(admission);
    });

    it("queues one full scan while the setting is on", async () => {
        await expect(processLibraryAutoSync()).resolves.toBe(true);

        // Without a user, the scan sends no notification every hour.
        expect(requestScan.mock.calls).toEqual([[null, "library-auto-sync"]]);
        expect(release).toHaveBeenCalledWith(admission, false);
    });

    it.each([
        ["the setting is off", { autoSync: false }],
        ["the settings do not exist yet", null],
    ])("does not scan when %s", async (_case, stored) => {
        settings.mockResolvedValue(stored);

        await expect(processLibraryAutoSync()).resolves.toBe(false);

        expect(admit).not.toHaveBeenCalled();
        expect(requestScan).not.toHaveBeenCalled();
    });

    it("reads the stored setting instead of a cached copy", async () => {
        settings.mockImplementation(async (fresh?: boolean) => ({
            autoSync: !fresh,
        }));

        await expect(processLibraryAutoSync()).resolves.toBe(false);

        expect(requestScan).not.toHaveBeenCalled();
    });

    it("skips its turn while a scan or an organization runs", async () => {
        admit.mockResolvedValue({ admitted: false, reason: "active" });

        await expect(processLibraryAutoSync()).resolves.toBe(false);

        expect(requestScan).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    });

    it("frees library maintenance when the scan cannot be queued", async () => {
        requestScan.mockRejectedValue(new Error("Redis is down"));

        await expect(processLibraryAutoSync()).rejects.toThrow("Redis is down");

        expect(release).toHaveBeenCalledWith(admission, false);
    });
});
