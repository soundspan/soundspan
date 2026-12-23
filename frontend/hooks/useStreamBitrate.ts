import { skipToken, useQuery } from "@tanstack/react-query";
import {
    useAudioState,
    usePlaybackStatus,
    type Track,
} from "@/lib/audio-context";
import type { PlaybackStreamProfile } from "@/lib/audio-playback-context";
import { useAuth } from "@/lib/auth-context";
import { queryKeys } from "@/lib/queryKeys";
import { PROVIDER_STATUS_POSITIVE_TTL_MS } from "@/lib/providerStatus";
import { useProviderStatus } from "./useProviderStatus";
import { api } from "@/lib/api";

// ── TIDAL stream quality info ──────────────────────────────────────

/** TIDAL tier, codec and available lossless measurements. */
export interface TidalStreamQuality {
    /** Quality tier: HIGH, LOSSLESS, HI_RES_LOSSLESS, etc. */
    quality: string;
    /** Codec: AAC, FLAC, etc. */
    codec: string;
    /** Bit depth (e.g. 16, 24) — only for lossless+ */
    bitDepth?: number;
    /** Sample rate in Hz (e.g. 44100, 96000) — only for lossless+ */
    sampleRate?: number;
}

// ── Local track quality info ───────────────────────────────────────

/** Source or playback quality from a local file or peer track row. */
export interface LocalTrackQuality {
    /** Codec name: FLAC, MPEG 1 Layer 3, AAC, Vorbis, etc. */
    codec: string;
    /** Bitrate in kbps (meaningful for lossy; variable for lossless) */
    bitrate: number | null;
    /** Sample rate in Hz (e.g. 44100, 96000) */
    sampleRate: number | null;
    /** Bit depth (e.g. 16, 24, 32) */
    bitDepth: number | null;
    /** Whether the format is lossless. Null when nothing proves it. */
    lossless: boolean | null;
}

/** Map raw music-metadata codec names to short friendly labels */
const CODEC_FRIENDLY_NAMES: Record<string, string> = {
    "MPEG 1 Layer 3": "MP3",
    "MPEG 2 Layer 3": "MP3",
    "MPEG 2.5 Layer 3": "MP3",
    "MPEG 4/ISO/AVC": "AAC",
    Vorbis: "OGG",
    Opus: "Opus",
    ALAC: "ALAC",
    FLAC: "FLAC",
    PCM: "WAV",
    WMA: "WMA",
    DSD: "DSD",
};

type Target =
    | { source: "local" | "playback"; id: string }
    | { source: "youtube"; id: string; usePublic: boolean; checkedAt: number }
    | { source: "tidal"; id: number; checkedAt: number };

interface Reading {
    bitrate?: number;
    codec?: string;
    tidalQuality?: TidalStreamQuality;
    localQuality?: LocalTrackQuality;
}

async function readQuality(
    target: Target,
    signal: AbortSignal,
): Promise<Reading> {
    if (target.source === "youtube") {
        const { abr, acodec } = await api.getYtMusicStreamInfo(
            target.id,
            undefined,
            { signal, usePublic: target.usePublic },
        );
        return { bitrate: abr, codec: acodec };
    }
    if (target.source === "tidal") {
        const info = await api.getTidalStreamInfo(target.id, undefined, signal);
        return {
            tidalQuality: {
                quality: info.quality,
                codec: info.acodec,
                bitDepth: info.bit_depth ?? undefined,
                sampleRate: info.sample_rate ?? undefined,
            },
        };
    }
    const info = await api.getLocalTrackAudioInfo(target.id, {
        playback: target.source === "playback",
        signal,
    });
    return {
        localQuality: {
            codec: info.codec || "Unknown",
            bitrate: info.bitrate,
            sampleRate: info.sampleRate,
            bitDepth: info.bitDepth,
            lossless: info.lossless ?? false,
        },
    };
}

function useQuality(userId: string, target: Target | null) {
    const result = useQuery({
        queryKey: queryKeys.playbackQuality(
            userId,
            target?.source ?? "local",
            target,
        ),
        queryFn:
            userId && target
                ? async ({ signal }) => {
                      const data = await readQuality(target, signal);
                      signal.throwIfAborted();
                      return data;
                  }
                : skipToken,
        retry: false,
        staleTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
        gcTime: PROVIDER_STATUS_POSITIVE_TTL_MS,
    });
    return userId && target && result.isSuccess ? result.data : null;
}

function sourceTarget(
    track: Track | null,
    access: ReturnType<typeof useProviderStatus>,
    profile: PlaybackStreamProfile | null,
): Target | null {
    // Until the player chose a source, it can still be a saved copy. A copy
    // describes itself, and the server's file does not play.
    if (!track || !access.userId || !profile) return null;
    if (profile.sourceType === "device") return null;
    const loaded = profile.youtube;
    const { available, isStatusResolved, checkedAt, status } = access;
    const { streamSource, tidalTrackId, youtubeVideoId, id } = track;
    if (streamSource === "youtube") {
        if (!isStatusResolved || !available || !youtubeVideoId) return null;
        const pinned = loaded?.videoId === youtubeVideoId ? loaded : undefined;
        if (pinned?.usePublic === false && !status?.authenticated) return null;
        return {
            source: "youtube",
            id: youtubeVideoId,
            usePublic: pinned?.usePublic ?? !status?.authenticated,
            checkedAt,
        };
    }
    if (streamSource === "tidal") {
        if (!isStatusResolved || !available || !tidalTrackId) return null;
        return { source: "tidal", id: tidalTrackId, checkedAt };
    }
    if (streamSource && streamSource !== "peer") return null;
    return id && !id.startsWith("lastfm-") ? { source: "local", id } : null;
}

/**
 * Use a short label for known codecs. Preserve unrecognized names as text.
 */
export function friendlyCodecName(raw: string): string {
    return Object.hasOwn(CODEC_FRIENDLY_NAMES, raw)
        ? CODEC_FRIENDLY_NAMES[raw]
        : raw;
}

/**
 * Format a positive sample rate in kilohertz with at most one decimal place.
 */
export function formatSampleRateKHz(hz?: number | null): string | null {
    if (!hz || !Number.isFinite(hz) || hz <= 0) return null;
    const khz = hz / 1000;
    const label = Number.isInteger(khz)
        ? khz.toString()
        : khz.toFixed(1).replace(/\.0$/, "");
    return `${label}kHz`;
}

function normalizeCodecLabel(raw?: string | null): string | null {
    if (!raw) return null;
    const normalized = raw.trim();
    if (!normalized) return null;
    return friendlyCodecName(normalized).toUpperCase();
}

/**
 * Prefer the playback representation for a direct local stream.
 */
export function resolveEffectiveLocalPlaybackQuality(input: {
    sourceQuality: LocalTrackQuality | null;
    playbackQuality: LocalTrackQuality | null;
    streamProfile: PlaybackStreamProfile | null;
}): LocalTrackQuality | null {
    if (!input.streamProfile || input.streamProfile.sourceType !== "local") {
        return input.sourceQuality;
    }

    return input.playbackQuality ?? input.sourceQuality;
}

/**
 * Recognize lossless TIDAL streams by measured depth and rate, tier or codec.
 */
export function isLikelyLosslessTidal(quality: TidalStreamQuality): boolean {
    if (quality.bitDepth && quality.sampleRate) return true;
    if (/LOSSLESS/i.test(quality.quality || "")) return true;
    const codec = normalizeCodecLabel(quality.codec);
    return (
        codec === "FLAC" ||
        codec === "ALAC" ||
        codec === "WAV" ||
        codec === "PCM"
    );
}

/**
 * Estimate lossy bitrate from the TIDAL quality tier.
 */
export function estimateTidalLossyBitrateKbps(
    qualityTier?: string,
): number | null {
    const tier = (qualityTier || "").toUpperCase();
    if (tier === "LOW") return 96;
    if (tier === "MEDIUM") return 160;
    if (tier === "HIGH") return 320;
    return null;
}

/**
 * Format available quality measurements or the TIDAL bitrate estimate.
 */
export function formatTidalQualityBadge(
    quality?: TidalStreamQuality | null,
): string | null {
    if (!quality) return null;
    const codec = normalizeCodecLabel(quality.codec);

    if (isLikelyLosslessTidal(quality)) {
        const sampleRate = formatSampleRateKHz(quality.sampleRate);
        if (codec && sampleRate) {
            return `${codec} · ${quality.bitDepth || "?"}/${sampleRate}`;
        }
        if (sampleRate) {
            return `${quality.bitDepth || "?"}/${sampleRate}`;
        }
        return codec || "Lossless";
    }

    const bitrate = estimateTidalLossyBitrateKbps(quality.quality);
    if (codec && bitrate) {
        return `${codec} · ${bitrate} kbps`;
    }
    if (bitrate) {
        return `${bitrate} kbps`;
    }
    return codec || null;
}

/**
 * Label local audio by sample rate for lossless formats and bitrate for lossy formats.
 */
export function formatLocalQualityBadge(
    quality?: LocalTrackQuality | null,
): string | null {
    if (!quality) return null;
    const codec = normalizeCodecLabel(quality.codec);
    const codecLabel = codec || "UNKNOWN";

    if (quality.lossless) {
        const sampleRate = formatSampleRateKHz(quality.sampleRate);
        if (sampleRate) {
            return `${codecLabel} · ${quality.bitDepth || "?"}/${sampleRate}`;
        }
        return codecLabel;
    }

    if (quality.bitrate && quality.bitrate > 0) {
        return `${codecLabel} · ${Math.round(quality.bitrate)} kbps`;
    }
    return codecLabel;
}

/**
 * Format the available YouTube Music codec and bitrate.
 */
export function formatYtQualityBadge(
    codec?: string | null,
    bitrate?: number | null,
): string | null {
    const codecLabel = normalizeCodecLabel(codec);
    const bitrateLabel =
        bitrate && bitrate > 0 ? `${Math.round(bitrate)} kbps` : null;

    if (codecLabel && bitrateLabel) return `${codecLabel} · ${bitrateLabel}`;
    if (codecLabel) return codecLabel;
    if (bitrateLabel) return bitrateLabel;
    return null;
}

/** Player badge appearance and formatted quality. */
export interface PlaybackQualityBadge {
    variant: "tidal" | "youtube" | "local";
    label: string;
}

/** Supported sources for choosing a player badge. */
export type PlaybackStreamSource =
    "local" | "peer" | "tidal" | "youtube" | "youtube-direct";

/**
 * Select the badge for a track using the available quality fields.
 */
export function resolvePlaybackQualityBadge(input: {
    streamSource?: PlaybackStreamSource;
    tidalQuality: TidalStreamQuality | null;
    localQuality: LocalTrackQuality | null;
    codec: string | null;
    bitrate: number | null;
}): PlaybackQualityBadge | null {
    if (input.streamSource === "tidal") {
        return {
            variant: "tidal",
            label: formatTidalQualityBadge(input.tidalQuality) || "Unknown",
        };
    }

    if (input.streamSource === "youtube") {
        return {
            variant: "youtube",
            label:
                formatYtQualityBadge(input.codec, input.bitrate) || "Unknown",
        };
    }

    const localLabel = formatLocalQualityBadge(input.localQuality);
    if (!localLabel) {
        return null;
    }

    return {
        variant: "local",
        label: localLabel,
    };
}

/**
 * Label a queued remote track before player measurements are available.
 */
export function resolvePlaybackQualityBadgeFromStreamSource(
    streamSource: PlaybackStreamSource | undefined,
): PlaybackQualityBadge | null {
    return resolvePlaybackQualityBadge({
        streamSource,
        tidalQuality: null,
        localQuality: null,
        codec: null,
        bitrate: null,
    });
}

/**
 * Formats that settle the question. An M4A or OGG container can hold lossy or
 * lossless audio.
 */
const COPY_IS_LOSSLESS: Record<string, boolean | undefined> = {
    FLAC: true,
    WAV: true,
    MP3: false,
    AAC: false,
    Opus: false,
};

/** Quality of the saved copy that plays, or null for a stream. */
function readSavedQuality(
    profile: PlaybackStreamProfile | null,
): LocalTrackQuality | null {
    if (profile?.sourceType !== "device") return null;
    const codec = profile.codec ?? "Unknown";
    return {
        codec,
        bitrate: profile.bitrateKbps,
        sampleRate: null,
        bitDepth: null,
        lossless: COPY_IS_LOSSLESS[codec] ?? null,
    };
}

/** Share a listener's quality probes. File statistics describe the source and the badge prefers the playback representation. */
export function useStreamBitrate() {
    const { currentTrack, playbackType } = useAudioState();
    const { streamProfile } = usePlaybackStatus();
    const { user } = useAuth();
    const track = playbackType === "track" ? currentTrack : null;
    const source = track?.streamSource;
    // The profile of the previous selection stays until the next one loads.
    const profile =
        track && streamProfile?.trackId === track.id ? streamProfile : null;
    const access = useProviderStatus(source === "tidal" ? "tidal" : "youtube", {
        enabled: source === "youtube" || source === "tidal",
        recheckKey: track?.id,
    });
    const target = sourceTarget(track, access, profile);
    const direct =
        !source && profile?.sourceType === "local" && profile.mode === "direct";
    const reading = useQuality(access.userId, target);
    const playback = useQuality(
        access.userId,
        direct && target?.source === "local"
            ? { source: "playback", id: target.id }
            : null,
    );
    const bitrate = reading?.bitrate ?? null;
    const codec = reading?.codec ?? null;
    const tidalQuality = reading?.tidalQuality ?? null;
    const savedQuality = readSavedQuality(profile);
    const localQuality = savedQuality ?? reading?.localQuality ?? null;
    const effective = resolveEffectiveLocalPlaybackQuality({
        sourceQuality: localQuality,
        playbackQuality: playback?.localQuality ?? null,
        streamProfile: direct ? profile : null,
    });
    // Without a server the account is unlocked, but not signed in.
    const canShowCopy = Boolean(user?.id && savedQuality);
    const qualityBadge =
        track && (access.userId || canShowCopy)
            ? resolvePlaybackQualityBadge({
                  streamSource: source,
                  tidalQuality,
                  localQuality: effective,
                  codec,
                  bitrate,
              })
            : null;
    return {
        bitrate,
        codec,
        tidalQuality,
        localQuality,
        qualityBadge,
        sourceType: profile?.sourceType ?? null,
    };
}
