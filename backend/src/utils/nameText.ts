/** Rules that make names in any script comparable. */
import { normalizeFullwidth, normalizeQuotes } from "./stringNormalization";

/**
 * Latin letters without a Unicode decomposition, as other sources spell them.
 * The keys are lowercase, because names are folded in lowercase.
 */
const LATIN_SPELLINGS: Readonly<Record<string, string>> = {
    æ: "ae",
    œ: "oe",
    ø: "o",
    ß: "ss",
    ł: "l",
    đ: "d",
    ð: "d",
    þ: "th",
    ħ: "h",
    ı: "i",
};
const LATIN_SPELLING = new RegExp(
    `[${Object.keys(LATIN_SPELLINGS).join("")}]`,
    "g",
);

/** Characters without a shape of their own, such as joiners and selectors. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
/** Ask for a symbol as text or as an emoji. They do not change its meaning. */
const PRESENTATION_SELECTORS = /[\ufe0e\ufe0f]/g;
/**
 * Everything except letters, their marks, numbers and "_". Marks stay, because
 * they are the vowels of Indic scripts and the voicing of kana. The spacing
 * modifiers and enclosing marks are signs, although Unicode counts some of the
 * former as letters.
 */
const SIGNS = /[^\p{L}\p{M}\p{N}_\s]|[\u02b0-\u02ff]|\p{Me}/gu;

/**
 * Remove the accents that Latin, Greek and Cyrillic letters share. Returns
 * decomposed text. Marks of other scripts stay.
 */
export function stripDiacritics(text: string): string {
    return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/** Report whether a name has a letter or a number of any script. */
export function hasLettersOrNumbers(name: string): boolean {
    return /(?![\u02b0-\u02ff])[\p{L}\p{N}]/u.test(name);
}

/** Write the voicing of kana as a mark of the letter, not as a sign after it. */
function attachVoicing(text: string): string {
    return text.replace(/\u309b/g, "\u3099").replace(/\u309c/g, "\u309a");
}

function collapseSpaces(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/**
 * Reduce a name to lowercase letters and numbers of all scripts. A name of
 * symbols only, such as "!!!", keeps them, so that it differs from other such
 * names. Only a blank name gives an empty text.
 *
 * The result is decomposed, as `Artist.normalizedName` is stored.
 */
export function normalizeNameText(name: string): string {
    const lower = normalizeFullwidth(normalizeQuotes(name)).toLowerCase();
    const visible = attachVoicing(lower.replace(INVISIBLE, ""));
    const text = collapseSpaces(stripDiacritics(visible).replace(SIGNS, ""));
    if (hasLettersOrNumbers(text)) return text;
    // The joiners stay here, because they tell composed emoji apart.
    return visible.trim() ? symbolText(lower) : "";
}

function symbolText(name: string): string {
    return collapseSpaces(
        name.replace(PRESENTATION_SELECTORS, "").normalize("NFD"),
    );
}

/**
 * Turn the result of `normalizeNameText` into the form for scores. One Hangul
 * syllable or voiced kana counts as one character, and width variants and
 * Latin spelling variants are equal. A symbol-only name stays as it is, or "ⓜ"
 * would become the letter. Repeating this on its result changes nothing.
 */
export function toComparableText(nameText: string): string {
    if (!hasLettersOrNumbers(nameText)) return nameText;
    // The variants can bring capitals, accents and signs of their own. "½"
    // becomes "1⁄2", which is not 12.
    const plain = stripDiacritics(nameText.normalize("NFKD").toLowerCase());
    const composed = plain
        .replace(LATIN_SPELLING, (letter) => LATIN_SPELLINGS[letter])
        .normalize("NFKC");
    return collapseSpaces(composed.replace(SIGNS, " "));
}
