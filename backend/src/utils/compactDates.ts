// A full date with the year first or last, such as 1995-02-18 or 2/18/1995.
const FULL_DATE =
    /\b(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})|(\d{1,2})[-./](\d{1,2})[-./](\d{4}))\b/g;

/**
 * Write full dates as one word with fixed digits, in the order they have.
 * Titles lose their punctuation when they are compared, and 1995-1-12 must not
 * read like 1995-11-2 then.
 */
export function compactDates(text: string): string {
    return text.replace(FULL_DATE, (_date, ...parts: (string | undefined)[]) =>
        parts
            .slice(0, 6)
            .map((part) => part?.padStart(2, "0") ?? "")
            .join(""),
    );
}

/** Shorten full dates to their year. */
export function datesToYears(text: string): string {
    return text.replace(FULL_DATE, "$1$6");
}
