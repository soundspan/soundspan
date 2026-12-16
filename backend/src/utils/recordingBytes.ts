// Library byte conversions for scanners, storage and playback. No I/O or provider dependencies.

/** A nonnegative integer that has not lost precision on input. */
export function isByteCount(value: unknown): value is bigint | number {
    return typeof value === "bigint"
        ? value >= 0n
        : typeof value === "number" &&
              Number.isSafeInteger(value) &&
              value >= 0;
}

/** Preserve exact counts for persistence, comparisons and totals. */
export function exactBytes(value: bigint | number): bigint {
    if (!isByteCount(value)) throw new RangeError("Invalid byte count");
    return BigInt(value);
}

/** Keep numeric clients compatible without silently rounding a stored size. */
export function numericBytes(value: bigint | number): number {
    if (!isByteCount(value) || value > Number.MAX_SAFE_INTEGER)
        throw new RangeError("Byte count exceeds the supported numeric range");
    return Number(value);
}

/** Derive unrounded decimal kbps for analytics and audio metadata. */
export function deriveBitrateKbps(
    fileSize: number | bigint | null,
    duration: number | null,
): number | null {
    if (
        fileSize === null ||
        fileSize < 0 ||
        duration === null ||
        !Number.isFinite(duration) ||
        duration <= 0
    )
        return null;
    return (numericBytes(fileSize) * 8) / duration / 1_000;
}

/** Project a database track to its numeric wire format without changing the row. */
export function withNumericFileSize<T extends { fileSize: number | bigint }>(
    row: T,
) {
    const { fileSize, ...rest } = row;
    return { ...rest, fileSize: numericBytes(fileSize) };
}
