import type { AddToPlaylistRef } from "../trackRef";

/** One heard play. The id makes every delivery of it idempotent. */
export interface HeardPlay {
    playId: string;
    startedAt: Date;
    track: AddToPlaylistRef;
}

/** Carries plays to the server. Replace it to queue plays while offline. */
export interface PlayTransport {
    /**
     * Reports that a play started. A late report must carry the start time,
     * so that it cannot replace the now-playing update of a newer song.
     */
    start(play: HeardPlay, isLate: boolean): Promise<unknown>;
    /** Reports a finished play that the server already knows. */
    complete(play: HeardPlay): Promise<unknown>;
    /** Reports a finished play whose start never reached the server. */
    recordCompleted(play: HeardPlay): Promise<unknown>;
}

export interface PlayRecorder {
    /** Records a play that just started. Call the result when it completes. */
    begin(track: AddToPlaylistRef): () => void;
}

interface PlayRecorderDependencies {
    transport: PlayTransport;
    /** Returns a check that turns false on logout or account switch. */
    captureSession: () => () => boolean;
    onFailure: (stage: "start" | "complete") => void;
    wait?: (delayMs: number) => Promise<void>;
}

const RETRY_DELAYS_MS = [2_000, 8_000];

const waitFor = (delayMs: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, delayMs));

function createPlayId(): string {
    // Browsers offer randomUUID only over HTTPS. Home servers often use HTTP.
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
    return [
        hex.slice(0, 4),
        hex.slice(4, 6),
        hex.slice(6, 8),
        hex.slice(8, 10),
        hex.slice(10),
    ]
        .map((part) => part.join(""))
        .join("-");
}

/** A rejected request stays rejected. Timeouts and rate limits can pass. */
function isPermanentFailure(error: unknown): boolean {
    if (!(error instanceof Error) || !("status" in error)) return false;
    const { status } = error;
    return (
        typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
    );
}

/** Creates a recorder that retries each delivery with the same play id. */
export function createPlayRecorder({
    transport,
    captureSession,
    onFailure,
    wait = waitFor,
}: PlayRecorderDependencies): PlayRecorder {
    async function deliver(
        stage: "start" | "complete",
        send: (attempt: number) => Promise<unknown>,
        isCurrent: () => boolean,
    ): Promise<boolean> {
        for (let attempt = 0; isCurrent(); attempt += 1) {
            try {
                await send(attempt);
                return true;
            } catch (error) {
                if (!isCurrent()) return false;
                const delayMs = RETRY_DELAYS_MS[attempt];
                if (delayMs === undefined || isPermanentFailure(error)) {
                    onFailure(stage);
                    return false;
                }
                await wait(delayMs);
            }
        }
        return false;
    }

    return {
        begin(track) {
            const isCurrent = captureSession();
            const play = {
                playId: createPlayId(),
                startedAt: new Date(),
                track,
            };
            const started = deliver(
                "start",
                (attempt) => transport.start(play, attempt > 0),
                isCurrent,
            );
            return () => {
                void started.then((known) =>
                    deliver(
                        "complete",
                        () =>
                            known
                                ? transport.complete(play)
                                : transport.recordCompleted(play),
                        isCurrent,
                    ),
                );
            };
        },
    };
}
