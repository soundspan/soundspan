/**
 * Add the version to a TIDAL title. TIDAL names a remix, a live version or a
 * remaster apart from the title, so two versions can share one title.
 */
export function qualifiedTidalTitle(
    title: string,
    version: string | null | undefined,
): string {
    if (!version) return title;
    const label = version.toLowerCase();
    const isNamed = ["(", "[", "- "].some((start) =>
        title.toLowerCase().includes(start + label),
    );
    return isNamed ? title : `${title} (${version})`;
}
