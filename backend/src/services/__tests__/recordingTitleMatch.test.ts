import { isWantedRecording } from "../recordingTitleMatch";

const recording = (title: string, disambiguation = "") => ({
    title,
    disambiguation,
});

describe("isWantedRecording", () => {
    it.each([
        ["Hurt", recording("Hurt")],
        ["Hurt (2011 Remaster)", recording("Hurt")],
        ["Hurt (feat. Guest)", recording("Hurt", "explicit")],
        ["Hurt (Live)", recording("Hurt (live)")],
        ["Hurt (Live)", recording("Hurt", "live, 1995-02-18: Omaha, NE")],
        [
            "Hurt - Live at Omaha",
            recording("Hurt", "live, 1995-02-18: Omaha, NE"),
        ],
        ["Hurt (Live Acoustic)", recording("Hurt", "live acoustic, 1995")],
        ["Live and Let Die", recording("Live and Let Die")],
        ["Hurt (Quiet Remix)", recording("Hurt (Quiet remix)")],
        ["÷", recording("÷")],
    ])("accepts the wanted version of %s", (wanted, found) => {
        expect(isWantedRecording(wanted, found)).toBe(true);
    });

    it.each([
        ["Hurt (Live)", recording("Hurt")],
        ["Hurt", recording("Hurt", "live, 1995-02-18: Omaha, NE")],
        ["Hurt", recording("Hurt (live)")],
        ["Hurt (Quiet Remix)", recording("Hurt")],
        ["Hurt (Quiet Remix)", recording("Hurt (Loud remix)")],
        ["Hurt", recording("Hurt Me")],
        ["Hurt - Live at Omaha", recording("Hurt", "live, 1995: London")],
        ["Hurt (Live Acoustic)", recording("Hurt", "live, 1995")],
        ["Live and Let Die", recording("Live and Let Die", "live, 1995")],
        ["Song (Part 1)", recording("Song (Part 2)")],
        ["÷", recording("×")],
    ])("rejects another recording for %s", (wanted, found) => {
        expect(isWantedRecording(wanted, found)).toBe(false);
    });
});
