/** Narrow an object from an application JSON response before inspecting its fields. */
export function isApiRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
