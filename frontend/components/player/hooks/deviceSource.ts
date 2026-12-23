import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import { deviceFileUrls } from "@/lib/deviceLibrary/runtime";

/** A source that streams from the server. */
export interface ServerSource {
    url: string;
    format: string | undefined;
}

/** Loads the copy on this device when its URL is ready, else the stream. */
export function loadPlaybackSource(
    server: ServerSource,
    trackId: string | null,
    autoplay: boolean,
): void {
    const lookup = trackId ? deviceFileUrls.lookup(trackId) : null;
    if (lookup?.status === "ready") {
        const { url, format } = lookup.source;
        audioEngine.load(url, autoplay, format);
        deviceFileUrls.hold("loaded", trackId);
        return;
    }
    audioEngine.load(server.url, autoplay, server.format);
    deviceFileUrls.hold("loaded", null);
}

/** Preloads the same source that `loadPlaybackSource` will use. */
export function preloadPlaybackSource(
    server: ServerSource,
    trackId: string,
): void {
    deviceFileUrls.hold("next", trackId);
    const preloadCopy = () => {
        const lookup = deviceFileUrls.lookup(trackId);
        if (lookup.status !== "ready") return false;
        const { url, format } = lookup.source;
        audioEngine.preload(url, format);
        deviceFileUrls.hold("preloaded", trackId);
        return true;
    };
    if (preloadCopy()) return;
    if (deviceFileUrls.lookup(trackId).status === "pending") {
        // A source comes back only while this track is still the next one.
        void deviceFileUrls.prepare(trackId).then((source) => {
            if (source) preloadCopy();
        });
        return;
    }
    audioEngine.preload(server.url, server.format);
    deviceFileUrls.hold("preloaded", null);
}
