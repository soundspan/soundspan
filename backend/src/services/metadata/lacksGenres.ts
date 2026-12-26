/** Whether a genre column holds no genre. Old rows can hold one text. */
export function lacksGenres(value: unknown): boolean {
    if (typeof value === "string") return value.trim() === "";
    return !Array.isArray(value) || value.length === 0;
}
