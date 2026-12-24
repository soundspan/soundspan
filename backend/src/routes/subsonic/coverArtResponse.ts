import type { Request, Response } from "express";
import {
    negotiateCoverArtFormat,
    resizeCoverArt,
    snapCoverArtSize,
} from "../../services/coverArtResize";

/** Image bytes with their declared media type. */
export interface CoverImage {
    buffer: Buffer;
    contentType: string;
}

/** Send cover art at the requested size and in a format the client accepts. */
export async function sendCoverArt(
    req: Request,
    res: Response,
    { buffer, contentType }: CoverImage,
    cacheControl: string,
): Promise<void> {
    const resized = await resizeCoverArt({
        buffer,
        contentType,
        size: snapCoverArtSize(req.query.size),
        format: negotiateCoverArtFormat(req.headers.accept),
    });
    res.setHeader("Content-Type", resized.contentType ?? contentType);
    res.setHeader("Cache-Control", cacheControl);
    res.setHeader("Accept-Ranges", "bytes");
    res.status(200).send(resized.buffer);
}
