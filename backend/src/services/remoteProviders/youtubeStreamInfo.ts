import { z } from "zod";

const metric = z
    .number()
    .nonnegative()
    .nullable()
    .transform((value) => value ?? 0);
const metadata = z.object({
    videoId: z.string(),
    duration: metric,
    abr: metric,
    acodec: z
        .string()
        .nullable()
        .transform((value) => value ?? ""),
    content_type: z.string().min(1),
});

/** Accept the requested recording alone. Discard the IP-bound URL, expiry and extra fields. */
export function readYouTubeStreamInfo(id: string, value: unknown) {
    const parsed = metadata.safeParse(value);
    if (!parsed.success || parsed.data.videoId !== id)
        throw new Error("Invalid YouTube Music stream metadata");
    return parsed.data;
}
