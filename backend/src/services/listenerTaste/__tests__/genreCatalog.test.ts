const queryRaw = jest.fn();
jest.mock("../../../utils/db", () => ({ prisma: { $queryRaw: queryRaw } }));

import { findCatalogGenres } from "../genreCatalog";

describe("genre lookup", () => {
    beforeEach(() => queryRaw.mockReset());

    it("skips the library aggregation without genres", async () => {
        expect(await findCatalogGenres([])).toEqual([]);
        expect(queryRaw).not.toHaveBeenCalled();
    });

    it("rejects malformed rows", async () => {
        queryRaw.mockResolvedValue([{ genre: "dub", label: null }]);
        await expect(findCatalogGenres(["dub"])).rejects.toThrow();
    });
});
