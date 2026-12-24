const FULL_DATE = /\b(\d{4})[-./](\d{1,2})[-./](\d{1,2})\b/g;

/**
 * Write full dates as one word of eight digits. Titles lose their punctuation
 * when they are compared, and 1995-1-12 must not read like 1995-11-2 then.
 */
export function compactDates(text: string): string {
    return text.replace(
        FULL_DATE,
        (_date, year: string, month: string, day: string) =>
            year + month.padStart(2, "0") + day.padStart(2, "0"),
    );
}

/** Shorten full dates to their year. */
export function datesToYears(text: string): string {
    return text.replace(FULL_DATE, "$1");
}
