import { asPlainObject } from "../../utils/plainObject";

/** Failure text that may reach Activity. Provider text never does. */
export type SongDownloadFailure =
    | "Download failed"
    | "TIDAL download failed"
    | "YouTube Music download failed"
    | "Song is not available in lossless quality"
    | "Video is not a song on YouTube Music"
    | "The music folder cannot add files safely"
    | "The TIDAL sidecar needs an update"
    | "The YouTube Music sidecar needs an update"
    | "The TIDAL file disappeared"
    | "Song target is not valid"
    | "Downloaded file is outside the music library";

/** Log fields that explain a failure without request headers or song names. */
export interface SongDownloadDiagnostic {
    httpStatus?: number;
    code?: string;
}

/** Read the HTTP status and error code of a failed provider request. */
export function providerDiagnostic(error: unknown): SongDownloadDiagnostic {
    const { response, code } = asPlainObject(error);
    const { status } = asPlainObject(response);
    return {
        ...(typeof status === "number" ? { httpStatus: status } : {}),
        ...(typeof code === "string" ? { code } : {}),
    };
}

/** A song download failure with a safe message and a retry decision. */
export class SongDownloadError extends Error {
    constructor(
        readonly failure: SongDownloadFailure,
        /** False when the provider's answer cannot change on a retry. */
        readonly retryable: boolean,
        readonly diagnostic: SongDownloadDiagnostic = {},
    ) {
        super(failure);
        this.name = "SongDownloadError";
    }
}
