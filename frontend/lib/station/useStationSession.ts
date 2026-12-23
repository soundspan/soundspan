"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import type { QueueItem } from "@/lib/queue-item";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import {
    readStationSession,
    writeStationSession,
    type StationSession,
} from "./stationSession";

/** The running session, for rendering and for late callbacks. */
export interface StationSessionStore {
    session: StationSession | null;
    /** The session right now, ahead of the next render. */
    current: () => StationSession | null;
    /** Replace the session. Null ends the station. */
    set: (session: StationSession | null) => void;
}

/** Hold one listener's session and keep its stored copy in step. */
export function useStationSession(
    queue: readonly QueueItem[],
): StationSessionStore {
    const { keys } = usePlaybackStorage();
    const [session, setSession] = useState(() =>
        readStationSession(keys.STATION_SESSION, queue),
    );
    const latest = useRef(session);
    const current = useCallback(() => latest.current, []);
    const set = useCallback(
        (next: StationSession | null) => {
            latest.current = next;
            setSession(next);
            writeStationSession(keys.STATION_SESSION, next);
        },
        [keys],
    );
    return useMemo(() => ({ session, current, set }), [session, current, set]);
}
