import { attachmentDisposition } from "../attachmentDisposition";

describe("attachmentDisposition", () => {
    it("names a plain title in both forms", () => {
        expect(attachmentDisposition("Episode 1", "mp3", "episode")).toBe(
            "attachment; filename=\"Episode 1.mp3\"; filename*=UTF-8''Episode%201.mp3",
        );
    });

    it("keeps Unicode in the extended form only", () => {
        expect(attachmentDisposition("Café 😀 (a)", "m4a", "episode")).toBe(
            "attachment; filename=\"Caf_ _ (a).m4a\"; filename*=UTF-8''Caf%C3%A9%20%F0%9F%98%80%20%28a%29.m4a",
        );
    });

    it.each([
        'x"; filename="evil.exe',
        "x\r\nSet-Cookie: a=b",
        "x\u2028y\u0000z",
        "../../etc/passwd",
        "half \ud83d pair",
        "100%41",
    ])("contains the title %j", (title) => {
        const header = attachmentDisposition(title, "mp3", "episode");
        expect(header).toMatch(
            /^attachment; filename="[^"\\/%\r\n]+\.mp3"; filename\*=UTF-8''[\w.~!%-]+\.mp3$/,
        );
        expect(header).not.toMatch(/[^\x20-\x7e]/);
    });

    it.each(["", " ... ", "\u0000"])("falls back for %j", (title) => {
        expect(attachmentDisposition(title, "mp3", "episode")).toContain(
            'filename="episode.mp3"',
        );
    });

    it("bounds the name without splitting a character", () => {
        const header = attachmentDisposition(
            `${"a".repeat(119)}😀`,
            "mp3",
            "episode",
        );
        expect(header).toContain(`filename="${"a".repeat(119)}.mp3"`);
    });
});
