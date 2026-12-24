import { isWantedRecording, songNameOf } from "../recordingTitleMatch";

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
        ["Hurt (Live Acoustic)", recording("Hurt", "live acoustic, 1995")],
        ["Hurt (Live 1995-2-3)", recording("Hurt", "live, 1995-02-03")],
        ["Hurt (Live 1995-2-3)", recording("Hurt (Live 1995-02-03)")],
        ["Hurt (Clean)", recording("Hurt", "clean")],
        ["Hurt (Clean)", recording("Hurt", "censored version")],
        ["Hurt", recording("Hurt", "original album version, stereo")],
        ["Hurt", recording("Hurt", "2011 remaster")],
        ["Hurt (Radio Version)", recording("Hurt (radio version)", "radio")],
        ["Hurt (Clean Version Remastered)", recording("Hurt", "clean")],
        ["Hurt (feat. Clean Bandit)", recording("Hurt")],
        ["Hurt (Clean 2011 Remaster)", recording("Hurt", "clean")],
        ["Come Clean - Remastered", recording("Come Clean")],
        ["Hurt (Re-Recorded)", recording("Hurt (re-recorded)")],
        [
            "Hurt (feat. B - Clean Version)",
            recording("Hurt (feat. B - Clean Version)"),
        ],
        ["Hurt (Live 2/3/1995)", recording("Hurt (Live 02/03/1995)")],
        ["Hurt (Clean Version)", recording("Hurt (clean)")],
        ["Come Clean", recording("Come Clean")],
        ["Hurt (feat. Guest - Live)", recording("Hurt (feat. Guest - Live)")],
        ["Live and Let Die", recording("Live and Let Die")],
        ["Hurt (Quiet Remix)", recording("Hurt (Quiet remix)")],
        ["÷", recording("÷")],
        ["Hurt (Live)", recording("Hurt", "live")],
        ["Hurt (Live)", recording("Hurt", "live, 1995-02-18")],
        ["Hurt - Live at Omaha", recording("Hurt", "live, Omaha")],
        ["Hurt (Live 1995-2-18)", recording("Hurt", "live, 1995-02-18")],
        ["Hurt (Live 1995/2/3)", recording("Hurt", "live, 1995/02/03")],
        ["Hurt (Live 2/18/1995)", recording("Hurt", "live, 02/18/1995")],
        ["Hurt (Demo)", recording("Hurt", "demo")],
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
        ["Hurt (Live 1995)", recording("Hurt", "live, 1996-02-18: Omaha, NE")],
        ["Live and Let Die", recording("Live and Let Die", "live, 1995")],
        ["Hurt (Live 1995-02-03)", recording("Hurt", "live, 1995-03-02")],
        ["Hurt (Live 1995-2-3)", recording("Hurt", "live, 1995-3-2")],
        ["Hurt (Live 1995-1-12)", recording("Hurt (Live 1995-11-2)")],
        ["Hurt (Clean)", recording("Hurt", "explicit")],
        ["Hurt (Clean 2011 Remaster)", recording("Hurt", "explicit")],
        ["Hurt (Clean Deluxe Edition)", recording("Hurt (Explicit)")],
        ["Hurt (Explicit)", recording("Hurt (Clean Deluxe Edition)")],
        ["Hurt (Clean Stereo Version)", recording("Hurt (Explicit)")],
        ["Hurt (2011 Remastered Clean Edition)", recording("Hurt")],
        ["Hurt", recording("Hurt", "2011 re-recording")],
        ["Hurt", recording("Hurt", "sped up")],
        ["Hurt", recording("Hurt", "single version")],
        ["Hurt", recording("Hurt", "single-version")],
        ["Hurt", recording("Hurt", "single  version")],
        ["Hurt (Live)", recording("Hurt", "live, cover version")],
        ["Hurt (Live)", recording("Hurt", "live, censored lyrics")],
        ["Hurt (Live)", recording("Hurt", "live, re-recording")],
        ["Hurt", recording("Hurt", "feat. Guest, cover version")],
        ["Hurt (Clean)", recording("Hurt", "explicit, feat. Clean Bandit")],
        ["Hurt", recording("Hurt", "feat. Guest (live)")],
        ["Hurt", recording("Hurt", "feat. Guest - acoustic version")],
        [
            "Hurt (Live at Wembley)",
            recording("Hurt", "live, Wembley, radio version"),
        ],
        ["Hurt (feat. Guest - Take 2)", recording("Hurt")],
        ["Hurt (feat. Guest - Radio Version)", recording("Hurt")],
        ["Hurt", recording("Hurt", "radio version")],
        ["Hurt", recording("Hurt", "extended version")],
        ["Hurt", recording("Hurt", "censored version")],
        ["Hurt", recording("Hurt", "take 2")],
        ["Hurt", recording("Hurt", "alternate take")],
        ["Hurt (feat. B - Clean Version)", recording("Hurt [Explicit]")],
        ["Hurt [Explicit]", recording("Hurt (feat. B - Clean Version)")],
        [
            "Hurt (Live in York)",
            recording("Hurt", "live, 1995-02-18: New York, NY"),
        ],
        ["Hurt (Clean Version Remastered)", recording("Hurt", "explicit")],
        ["Hurt", recording("Hurt (Remastered Clean Version)")],
        ["Hurt (Live 1/12/1995)", recording("Hurt (Live 11/2/1995)")],
        ["Hurt (Clean Version)", recording("Hurt (Explicit)")],
        ["Hurt", recording("Hurt", "clean")],
        ["Hurt (Live 1995-02-02)", recording("Hurt", "live, 1995-02-04")],
        ["Hurt (feat. Guest - Live)", recording("Hurt")],
        ["Song (Part 1)", recording("Song (Part 2)")],
        ["÷", recording("×")],
        // A comment that says more than the title is a doubt.
        ["Hurt (Live)", recording("Hurt", "live, 1995-02-18: Omaha, NE")],
        [
            "Hurt - Live at Omaha",
            recording("Hurt", "live, 1995-02-18: Omaha, NE"),
        ],
        ["Hurt (Live 1995)", recording("Hurt", "live, 1995-02-18: Omaha, NE")],
        [
            "Hurt (Live 1995-02-18)",
            recording("Hurt", "live, 1995-02-18: Omaha, NE"),
        ],
        [
            "Hurt (Live at the Forum, Omaha)",
            recording("Hurt", "live, 1995-02-18: The Forum, Omaha, NE"),
        ],
        ["Hurt (Live 2012)", recording("Hurt", "live, 20/12/1995")],
        ["Hurt", recording("Hurt", "single - version")],
        ["Hurt (Live)", recording("Hurt", "live, sped - up")],
        ["Hurt (Live)", recording("Hurt", "live, take #2")],
        ["Hurt", recording("Hurt", "version 2")],
        ["Hurt", recording("Hurt", "2011 remaster, feat. Guest")],
        ["Hurt", recording("Hurt", "feat. Guest. Version 2")],
        ["Hurt (feat. Guest)", recording("Hurt", "feat. Guest")],
        ["Hurt (feat. Live)", recording("Hurt", "live")],
        ["Live  and Let Die", recording("Live and Let Die", "live")],
        ["Hurt (Explicit)", recording("Hurt", "feat. Guest. Censored")],
        ["Hurt", recording("Hurt", "feat. Guest / version 2")],
        ["Hurt", recording("Hurt", "feat. Guest • version 2")],
        ["Hurt (Explicit)", recording("Hurt", "feat. Guest | censored")],
        ["Hurt (Explicit)", recording("Hurt", "feat. Guest / clean version")],
        ["Hurt (Demo)", recording("Hurt", "demo #2")],
        ["Hurt (Remix)", recording("Hurt", "remix 2")],
        ["Hurt (Live)", recording("Hurt", "live, re\u2011recorded")],
    ])("rejects another recording for %s", (wanted, found) => {
        expect(isWantedRecording(wanted, found)).toBe(false);
    });
});

describe("songNameOf", () => {
    it.each([
        ["Hurt - Live at Omaha", "Hurt"],
        ["Hurt (Live)", "Hurt"],
        ["Live and Let Die", "Live and Let Die"],
        ["(Live)", "(Live)"],
    ])("drops the version label of %s", (title, name) => {
        expect(songNameOf(title)).toBe(name);
    });
});
