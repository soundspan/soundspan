import { z } from "zod";

const measurement = z.number().nonnegative().nullish();
const metadata = z.object({
    trackId: z.number().int().positive(),
    quality: z.string(),
    acodec: z.string(),
    content_type: z.string(),
    bit_depth: measurement,
    sample_rate: measurement,
});

/** Accept only metadata for the requested track. Preserve unknown lossless measurements. */
export function readTidalStreamInfo(trackId: number, value: unknown) {
    const parsed = metadata.safeParse(value);
    if (!parsed.success || parsed.data.trackId !== trackId)
        throw new Error("Invalid TIDAL stream metadata");
    return parsed.data;
}
