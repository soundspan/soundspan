/** Views of the My History page. */
export type HistoryView = "recent" | "statistics" | "year";

/** The part of the page state that the address carries. */
export interface HistoryRoute {
    view: HistoryView;
    /** Year in review only. Null means the current year. */
    year: number | null;
}

const HISTORY_PATH = "/my-history";
const FIRST_YEAR = 1970;

function parseYear(value: string | null, currentYear: number): number | null {
    if (!value || !/^\d{4}$/.test(value)) return null;
    const year = Number(value);
    return year >= FIRST_YEAR && year <= currentYear ? year : null;
}

/** Reads the view and year from the address. Unknown values fall back. */
export function parseHistoryRoute(
    params: Pick<URLSearchParams, "get">,
    currentYear: number,
): HistoryRoute {
    const view = params.get("view");
    if (view === "statistics") return { view, year: null };
    if (view !== "year") return { view: "recent", year: null };
    return { view, year: parseYear(params.get("year"), currentYear) };
}

/** Builds the address of a view. */
export function historyHref({ view, year }: HistoryRoute): string {
    if (view === "recent") return HISTORY_PATH;
    const params = new URLSearchParams({ view });
    if (view === "year" && year !== null) params.set("year", String(year));
    return `${HISTORY_PATH}?${params.toString()}`;
}

/**
 * Years to offer: from the first remaining play to the current year, newest
 * first. The selected year is always offered, even after a history clear.
 */
export function reviewYears(
    firstDay: string | null | undefined,
    selectedYear: number,
    currentYear: number,
): number[] {
    const firstYear = firstDay ? Number(firstDay.slice(0, 4)) : currentYear;
    const oldest = Math.max(FIRST_YEAR, Math.min(firstYear, selectedYear));
    return Array.from(
        { length: Math.max(1, currentYear - oldest + 1) },
        (_unused, index) => currentYear - index,
    );
}
