import { toGenrePage } from "../pickerPages";

const rows = ["rock", "jazz", "zydeco"].map((genre, index) => ({
    genre,
    label: genre.toUpperCase(),
    local: true,
    weight: 3 - index,
}));

describe("genre pages", () => {
    it("continues after the last returned genre while more rows exist", () => {
        const page = toGenrePage(rows, 2);
        expect(page.items.map((item) => item.genre)).toEqual(["rock", "jazz"]);
        expect(page.nextCursor).toEqual({
            local: true,
            weight: 2,
            genre: "jazz",
        });
    });

    it("ends when the rows fit or are missing", () => {
        expect(toGenrePage(rows, 3).nextCursor).toBeNull();
        expect(toGenrePage([], 3)).toEqual({ items: [], nextCursor: null });
    });
});
