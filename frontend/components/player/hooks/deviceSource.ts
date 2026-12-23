import { audioEngine } from "@/lib/audio-engine/audioPlaybackOrchestratorRuntime";
import type { PlaybackStreamProfile } from "@/lib/audio-playback-context";
import type { DeviceSource } from "@/lib/deviceLibrary/fileUrls";
import { deviceFileUrls } from "@/lib/deviceLibrary/runtime";

/** A source that streams from the server. */
export interface ServerSource {
    url: string;
    format: string | undefined;
}

const SAVED_CODECS: Record<string, string> = {
    mp3: "MP3",
    flac: "FLAC",
    // The container holds AAC or ALAC, and the file index does not say which.
    mp4: "M4A",
    aac: "AAC",
    ogg: "OGG",
    opus: "Opus",
    wav: "WAV",
};

function describeCopy(
    trackId: string,
    { format, bitrateKbps }: DeviceSource,
): PlaybackStreamProfile {
    return {
        mode: "direct",
        trackId,
        sourceType: "device",
        codec: SAVED_CODECS[format ?? ""] ?? null,
        bitrateKbps,
    };
}

/**
 * Loads the copy on this device when its URL is ready, else the stream.
 * Returns the profile of the copy, or null when the stream plays.
 */
export function loadPlaybackSource(
    server: ServerSource,
    trackId: string | null,
    autoplay: boolean,
): PlaybackStreamProfile | null {
    const lookup = trackId ? deviceFileUrls.lookup(trackId) : null;
    if (trackId && lookup?.status === "ready") {
        const { url, format } = lookup.source;
        audioEngine.load(url, autoplay, format);
        deviceFileUrls.hold("loaded", trackId);
        return describeCopy(trackId, lookup.source);
    }
    audioEngine.load(server.url, autoplay, server.format);
    deviceFileUrls.hold("loaded", null);
    return null;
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
