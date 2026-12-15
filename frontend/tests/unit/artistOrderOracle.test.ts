import assert from "node:assert/strict";
import test from "node:test";
import { separateArtists } from "../../lib/separate-artists";

function adjacent(sequence: string, previous: string) {
    return Array.from(sequence).filter(
        (key, i) => key === (i ? sequence[i - 1] : previous),
    ).length;
}

function minimumByMultiset(sequences: string[], previous: string) {
    const minima = new Map<string, number>();
    for (const sequence of sequences) {
        const key = [...sequence].sort().join("");
        minima.set(
            key,
            Math.min(minima.get(key) ?? Infinity, adjacent(sequence, previous)),
        );
    }
    return minima;
}

function checkOrders(sequences: string[], previous: string) {
    const minima = minimumByMultiset(sequences, previous);
    for (const sequence of sequences) {
        const input = Array.from(sequence, (artist) => ({ artist }));
        Object.freeze(input);
        const output = separateArtists(
            input,
            (track) => track.artist,
            previous,
        );
        const key = [...sequence].sort().join("");
        const actual = output.map((track) => track.artist).join("");
        assert.equal(
            adjacent(actual, previous),
            minima.get(key),
            previous + "|" + sequence,
        );
        assert.equal(output.length, input.length);
        for (const artist of "ABC") {
            const expected = input.filter((track) => track.artist === artist);
            const ordered = output.filter((track) => track.artist === artist);
            assert.equal(ordered.length, expected.length);
            expected.forEach((track, i) => assert.equal(ordered[i], track));
        }
    }
}

test("every queue through eight tracks attains the exhaustive minimum with and without a pinned artist", () => {
    let sequences = [""];
    for (let length = 0; length <= 8; length++) {
        checkOrders(sequences, "");
        checkOrders(sequences, "A");
        sequences = sequences.flatMap((queue) =>
            Array.from("ABC", (artist) => queue + artist),
        );
    }
});
