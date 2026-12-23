import {
    compareGenres,
    pageGenreCatalog,
    type CatalogGenre,
    type GenreCursor,
} from "../pickerPages";

const catalog: CatalogGenre[] = [
    { genre: "rock", label: "Rock", local: true, weight: 9 },
    { genre: "jazz", label: "Jazz", local: true, weight: 1 },
    { genre: "math rock", label: "Math Rock", local: true, weight: 1 },
    { genre: "zydeco", label: "Zydeco", local: false, weight: 50 },
].sort(compareGenres);

function readAll(q: string, limit: number): string[] {
    const found: string[] = [];
    let cursor: GenreCursor | null = null;
    for (let page = 0; page < 10; page += 1) {
        const result = pageGenreCatalog(catalog, { q, limit, cursor });
        found.push(...result.items.map((item) => item.genre));
        cursor = result.nextCursor;
        if (!cursor) return found;
    }
    throw new Error("Genre paging did not end");
}

describe("genre paging", () => {
    it("walks every genre once, local first, without a minimum track count", () => {
        const expected = ["rock", "jazz", "math rock", "zydeco"];
        for (const limit of [1, 2, 3, 4]) {
            expect(readAll("", limit)).toEqual(expected);
        }
    });

    it("searches case-insensitively inside the name", () => {
        expect(readAll(" ROCK ", 1)).toEqual(["rock", "math rock"]);
    });

    it("continues after a cursor whose genre has left the library", () => {
        const page = pageGenreCatalog(catalog, {
            q: "",
            limit: 5,
            cursor: { local: true, weight: 1, genre: "kraut" },
        });
        expect(page.items.map((item) => item.genre)).toEqual([
            "math rock",
            "zydeco",
        ]);
    });
});
