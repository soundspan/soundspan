import { z } from "zod";
import { optionalIsrc, parseRows } from "../parseRows";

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

describe("parseRows", () => {
    const row = z.object({ id: z.number() });

    it("drops broken rows next to usable ones", () => {
        expect(parseRows([{ id: 1 }, {}], row)).toEqual([{ id: 1 }]);
        expect(parseRows([], row)).toEqual([]);
    });

    it("refuses a reply without any usable row", () => {
        expect(() => parseRows([{}, null], row)).toThrow("no usable row");
    });
});
