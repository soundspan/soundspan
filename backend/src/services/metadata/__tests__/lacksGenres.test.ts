import { lacksGenres } from "../lacksGenres";

it.each([
    [null, true],
    [undefined, true],
    [[], true],
    [" ", true],
    [["dub"], false],
    ["Indie, Dream Pop", false],
])("judges %j: %s", (value, expected) => {
    expect(lacksGenres(value)).toBe(expected);
});
