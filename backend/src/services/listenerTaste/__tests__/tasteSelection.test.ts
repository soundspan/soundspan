import { createSeededRng } from "../../artistSlotAllocation";
import { composeTasteSelection, type TasteCandidate } from "../tasteSelection";

function tracks(artistId: string, count: number): TasteCandidate[] {
    return Array.from({ length: count }, (_, index) => ({
        id: `${artistId}-${index}`,
        artistId,
    }));
}

function crowd(prefix: string, count: number): TasteCandidate[] {
    return Array.from({ length: count }, (_, index) => ({
        id: `${prefix}-${index}`,
        artistId: `${prefix}-artist-${index}`,
    }));
}

const select = (input: Partial<Parameters<typeof composeTasteSelection>[0]>) =>
    composeTasteSelection({
        lanes: [],
        filler: [],
        limit: 10,
        hintShare: 1,
        artistShareCeiling: 0.3,
        rng: createSeededRng(7),
        ...input,
    });

const countOf = (ids: string[], prefix: string) =>
    ids.filter((id) => id.startsWith(prefix)).length;

describe("taste selection", () => {
    it("gives a small artist lane its share beside a huge genre lane", () => {
        const ids = select({ lanes: [tracks("solo", 5), crowd("genre", 500)] });
        expect(ids).toHaveLength(10);
        expect(countOf(ids, "solo")).toBe(3);
    });

    it("caps one artist across choices and filler", () => {
        const ids = select({
            lanes: [tracks("solo", 20)],
            filler: [...tracks("solo", 20), ...crowd("other", 20)],
        });
        expect(ids).toHaveLength(10);
        expect(countOf(ids, "solo")).toBe(3);
    });

    it("reserves only the hinted share and fills the rest neutrally", () => {
        const ids = select({
            lanes: [crowd("hint", 50)],
            filler: crowd("neutral", 50),
            hintShare: 0.4,
        });
        expect(countOf(ids, "hint")).toBe(4);
        expect(countOf(ids, "neutral")).toBe(6);
    });

    it("returns each track once when choices overlap", () => {
        const shared = crowd("shared", 4);
        const ids = select({ lanes: [shared, shared], filler: shared });
        expect([...ids].sort()).toEqual(shared.map((track) => track.id));
    });

    it("selects nothing without candidates", () => {
        expect(select({ lanes: [[]] })).toEqual([]);
    });
});
