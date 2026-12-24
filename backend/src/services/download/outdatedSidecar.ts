/** A download sidecar that does not have the song endpoints yet. */
export class OutdatedSidecarError extends Error {
    constructor(readonly service: "TIDAL" | "YouTube Music") {
        super(`The ${service} sidecar needs an update`);
        this.name = "OutdatedSidecarError";
    }
}
