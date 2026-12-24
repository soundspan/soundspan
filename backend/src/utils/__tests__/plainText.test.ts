import { htmlToPlainText } from "../plainText";

describe("htmlToPlainText", () => {
    it("removes markup, decodes entities and joins lines", () => {
        expect(
            htmlToPlainText(
                '<p>Tom &amp; <a href="https://x.invalid?a=1&b=2">Jerry</a></p>\n<p>It&#8217;s &#x1F600; &unknown;</p>',
                100,
            ),
        ).toBe("Tom & Jerry It’s 😀 &unknown;");
    });

    it("decodes once, so escaped markup stays readable text", () => {
        expect(htmlToPlainText("1 &lt; 2 &amp;lt; 3", 100)).toBe(
            "1 < 2 &lt; 3",
        );
    });

    it("drops characters that XML cannot carry", () => {
        expect(htmlToPlainText("a&#1;b\u0000c&#xD800;d&#xFFFF;e", 100)).toBe(
            "a b cd e",
        );
        expect(htmlToPlainText("a&#x110000;b", 100)).toBe("ab");
    });

    it("caps the text without splitting a character", () => {
        expect(htmlToPlainText("abcdef", 3)).toBe("abc");
        expect(htmlToPlainText("ab😀", 3)).toBe("ab");
    });

    it("handles long unclosed markup in linear time", () => {
        const started = Date.now();
        htmlToPlainText("<".repeat(500_000), 10);
        htmlToPlainText("<a".repeat(250_000), 10);
        expect(Date.now() - started).toBeLessThan(2_000);
    });
});
