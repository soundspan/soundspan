import { optionalIsrc } from "../parseRows";

describe("optionalIsrc", () => {
    it.each([
        ["GBAYE9700105", "GBAYE9700105"],
        ["gb-aye-97-00105", "GBAYE9700105"],
        ["N/A", null],
        ["", null],
        [null, null],
        [undefined, null],
        [12, null],
    ])("reads %p as %p", (value, isrc) => {
        expect(optionalIsrc.parse(value)).toBe(isrc);
    });
});
