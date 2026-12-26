/** Whether a genre column holds no genre. */
export function lacksGenres(value: unknown): boolean {
    return !Array.isArray(value) || value.length === 0;
}
