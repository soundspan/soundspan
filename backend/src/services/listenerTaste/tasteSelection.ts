/**
 * Pure track selection from taste candidates. Every saved choice is one lane,
 * so a genre with thousands of tracks cannot crowd out a single saved artist.
 */
import { sampleUniform } from "../artistSlotAllocation";
import { applyArtistCap } from "../programmaticPlaylistArtistCap";

/** A playable track and the artist its share is counted against. */
export interface TasteCandidate {
    id: string;
    artistId: string;
}

/** Inputs for {@link composeTasteSelection}. */
export interface TasteSelectionInput {
    /** Candidates of each saved artist or genre. */
    lanes: readonly (readonly TasteCandidate[])[];
    /** Neutral candidates for the share that saved choices do not claim. */
    filler: readonly TasteCandidate[];
    limit: number;
    /** Share of the result reserved for saved choices, from 0 to 1. */
    hintShare: number;
    /** Largest share of the result one artist can take, from 0 to 1. */
    artistShareCeiling: number;
    rng?: () => number;
}

function shuffled<T>(items: readonly T[], rng: () => number): T[] {
    return sampleUniform([...items], items.length, rng);
}

function interleaveLanes(
    lanes: readonly (readonly TasteCandidate[])[],
    rng: () => number,
): TasteCandidate[] {
    const mixed = shuffled(lanes, rng).map((lane) => shuffled(lane, rng));
    const depth = Math.max(0, ...mixed.map((lane) => lane.length));
    const byId = new Map<string, TasteCandidate>();
    for (let index = 0; index < depth; index += 1) {
        for (const lane of mixed) {
            const candidate = lane[index];
            if (candidate && !byId.has(candidate.id)) {
                byId.set(candidate.id, candidate);
            }
        }
    }
    return [...byId.values()];
}

/** Select at most `limit` track ids, saved choices first, under one artist cap. */
export function composeTasteSelection(input: TasteSelectionInput): string[] {
    const rng = input.rng ?? Math.random;
    const cap = {
        maxPerArtist: Math.max(
            1,
            Math.floor(input.limit * input.artistShareCeiling),
        ),
        preserveInputOrder: true,
        getArtistId: (track: TasteCandidate) => track.artistId,
    };
    const hinted = applyArtistCap(interleaveLanes(input.lanes, rng), {
        ...cap,
        targetCount: Math.ceil(input.limit * input.hintShare),
    });
    const chosen = new Set(hinted.map((track) => track.id));
    const filled = applyArtistCap(
        shuffled(input.filler, rng).filter((track) => !chosen.has(track.id)),
        {
            ...cap,
            targetCount: input.limit - hinted.length,
            alreadySelected: hinted,
        },
    );
    return [...hinted, ...filled].map((track) => track.id);
}
