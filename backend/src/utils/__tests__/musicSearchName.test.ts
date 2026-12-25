import { normalizeForSearch } from "../musicSearchName";

describe("normalizeForSearch", () => {
    it.each([
        ["Record (Deluxe Edition) [2011]", "Record"],
        ["Song - 2011 Remaster", "Song"],
        ["Song - Remastered 2011", "Song"],
        ["Song  -  Live  Version ", "Song"],
        ["Song - 1999", "Song"],
        ["Song - Live - 1999", "Song"],
        ["(Part) One (Two) Three", "One Three"],
        ["Song (open", "Song (open"],
        ["((nested) rest)", "rest)"],
        ["Ｓｏｎｇ “Title”", 'Song "Title"'],
        ["Self-Titled", "Self-Titled"],
        ["(Untitled)", ""],
    ])("reduces %j to %j", (name, expected) => {
        expect(normalizeForSearch(name)).toBe(expected);
    });

    it.each([" ", "(", "[", "- ", "( "])(
        "stays fast for a long row of %j",
        (part) => {
            const started = performance.now();
            normalizeForSearch(`a${part.repeat(100_000)}b`);
            expect(performance.now() - started).toBeLessThan(1_000);
        },
    );
});
