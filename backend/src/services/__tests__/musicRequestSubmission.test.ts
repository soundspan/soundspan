const mockFindUser = jest.fn();
const mockFindRequest = jest.fn();
const mockFindOwnedReleases = jest.fn();
const mockFindSaveOwner = jest.fn();
const mockCreateRequest = jest.fn();
const mockApproveRequest = jest.fn();
const mockNotifyAdmins = jest.fn();

jest.mock("../../utils/db", () => ({
    prisma: {
        user: { findUnique: mockFindUser },
        musicRequest: { findUnique: mockFindRequest },
    },
}));
jest.mock("../listenerDiscovery/ownedReleases", () => ({
    findOwnedReleases: mockFindOwnedReleases,
}));
jest.mock("../songSave/saveFacts", () => ({
    findSaveOwner: mockFindSaveOwner,
}));
jest.mock("../musicRequestService", () => ({
    createRequest: mockCreateRequest,
    approveRequest: mockApproveRequest,
    notifyAdminsOfSubmission: mockNotifyAdmins,
}));

import { submitRequest } from "../musicRequestSubmission";

const input = {
    artistName: "Massive Attack",
    albumTitle: "Mezzanine",
    rgMbid: "4f9d25d1-32c2-4093-83a5-34fcbaaf6f25",
};
const pending = {
    ...input,
    id: "request-1",
    userId: "user-1",
    artistMbid: null,
    status: "pending",
};

describe("submitRequest", () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockFindUser.mockResolvedValue({ requestAutoApprove: true });
        mockFindOwnedReleases.mockResolvedValue(new Set());
        mockFindSaveOwner.mockResolvedValue("admin-1");
        mockCreateRequest.mockResolvedValue(pending);
        mockFindRequest.mockResolvedValue(pending);
        mockApproveRequest.mockResolvedValue({
            kind: "updated",
            request: { ...pending, status: "approved" },
            duplicate: false,
            dispatch: { type: "album", jobId: "job-1" },
        });
    });

    it("approves without asking an admin when the policy allows it", async () => {
        await expect(submitRequest("user-1", input)).resolves.toEqual({
            request: { ...pending, status: "approved" },
            dispatch: { type: "album", jobId: "job-1" },
        });
        expect(mockNotifyAdmins).not.toHaveBeenCalled();
    });

    it.each<[string, () => void]>([
        [
            "the user has no automatic approval",
            () => mockFindUser.mockResolvedValue({ requestAutoApprove: false }),
        ],
        ["the user is gone", () => mockFindUser.mockResolvedValue(null)],
        [
            "the policy cannot be read",
            () => mockFindUser.mockRejectedValue(new Error("db")),
        ],
        [
            "the library may own the album",
            () =>
                mockFindOwnedReleases.mockResolvedValue(
                    new Set([input.rgMbid]),
                ),
        ],
        [
            "no admin can own the download",
            () => mockFindSaveOwner.mockResolvedValue(null),
        ],
        [
            "the approval conflicts",
            () =>
                mockApproveRequest.mockResolvedValue({
                    kind: "conflict",
                    reason: "cancellation_pending",
                }),
        ],
        [
            "the approval fails",
            () => mockApproveRequest.mockRejectedValue(new Error("db")),
        ],
    ])("leaves the request to the admins when %s", async (_name, arrange) => {
        arrange();

        await expect(submitRequest("user-1", input)).resolves.toEqual({
            request: pending,
            dispatch: null,
        });
        expect(mockNotifyAdmins).toHaveBeenCalledWith(pending);
    });

    it.each<[string, () => void]>([
        [
            "the approval conflicts",
            () =>
                mockApproveRequest.mockResolvedValue({
                    kind: "conflict",
                    reason: "not_reviewable",
                }),
        ],
        [
            "the approval fails",
            () => mockApproveRequest.mockRejectedValue(new Error("db")),
        ],
        [
            "the library may own the album",
            () =>
                mockFindOwnedReleases.mockResolvedValue(
                    new Set([input.rgMbid]),
                ),
        ],
    ])(
        "returns a request that was declined meanwhile when %s",
        async (_name, arrange) => {
            arrange();
            mockFindRequest.mockResolvedValue({ ...pending, status: "denied" });

            await expect(submitRequest("user-1", input)).resolves.toEqual({
                request: { ...pending, status: "denied" },
                dispatch: null,
            });
            expect(mockNotifyAdmins).not.toHaveBeenCalled();
        },
    );

    it("asks the admins when the stored request cannot be read again", async () => {
        mockFindUser.mockResolvedValue({ requestAutoApprove: false });
        mockFindRequest.mockRejectedValue(new Error("db"));

        await expect(submitRequest("user-1", input)).resolves.toEqual({
            request: pending,
            dispatch: null,
        });
        expect(mockNotifyAdmins).toHaveBeenCalledWith(pending);
    });

    it("passes a refused submission on without approving anything", async () => {
        const refusal = new Error("Daily request limit reached");
        mockCreateRequest.mockRejectedValue(refusal);

        await expect(submitRequest("user-1", input)).rejects.toBe(refusal);
        expect(mockApproveRequest).not.toHaveBeenCalled();
        expect(mockNotifyAdmins).not.toHaveBeenCalled();
    });
});
