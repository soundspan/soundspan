jest.mock("../../../config", () => ({ config: {} }));
jest.mock("../../lidarr", () => ({ lidarrService: {} }));
jest.mock("../newReleases", () => ({}));
jest.mock("../ownedReleases", () => ({}));
jest.mock("../releaseLookupJobs", () => ({}));
jest.mock("../../listenerTaste/tasteProfile", () => ({}));
jest.mock("../../../utils/db", () => ({ prisma: {} }));

import type { ReleaseRadarItem } from "../../releaseContracts";
import { mergeRadarItems } from "../releaseRadar";

const item = (over: Partial<ReleaseRadarItem>): ReleaseRadarItem => ({
    id: "a",
    title: "One",
    artistName: "Air",
    artistCredit: "Air",
    albumMbid: "a",
    type: null,
    releaseDate: "2026-05-01",
    coverUrl: null,
    coverPending: false,
    source: "lidarr",
    status: "released",
    inLibrary: false,
    canDownload: true,
    ...over,
});
const followed = item({
    type: "EP",
    artistCredit: "Air & Beth",
    coverPending: true,
    source: "musicbrainz",
});

describe("mergeRadarItems", () => {
    it("lists a release of both sources once and fills in what Lidarr lacks", () => {
        const calendar = item({ id: 7, inLibrary: true });
        expect(mergeRadarItems([calendar], [followed])).toEqual([
            {
                ...calendar,
                type: "EP",
                artistCredit: "Air & Beth",
                coverPending: true,
            },
        ]);
    });

    it("keeps the Lidarr cover and releases of a single source", () => {
        const calendar = item({ id: 7, coverUrl: "https://lidarr/1" });
        const only = item({ id: 8, albumMbid: "b" });
        const other = { ...followed, id: "c", albumMbid: "c" };
        const merged = mergeRadarItems([calendar, only], [followed, other]);
        expect(merged.map(({ id }) => id)).toEqual([7, 8, "c"]);
        expect(merged[0]).toMatchObject({
            coverUrl: "https://lidarr/1",
            coverPending: false,
        });
    });
});
