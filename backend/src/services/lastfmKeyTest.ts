/** Asks Last.fm whether an API key works, for the admin connection test. */
import axios from "axios";
import { z } from "zod";
import { isInvalidKey, isProRequired } from "./lastfmAccess";
import { LASTFM_API_URL } from "./lastfmApi";

/**
 * - `works`: the key reads data
 * - `needsPro`: Last.fm knows the key, but its owner has no Pro subscription
 * - `invalid`: Last.fm does not know the key
 * - `unexpected`: Last.fm sent something else
 */
export type LastFmKeyState = "works" | "needsPro" | "invalid" | "unexpected";

const artistReply = z.object({ artist: z.object({}) });

function readState(reply: unknown): LastFmKeyState {
    if (artistReply.safeParse(reply).success) return "works";
    if (isProRequired(reply)) return "needsPro";
    return isInvalidKey(reply) ? "invalid" : "unexpected";
}

/** Test a key with a known artist. Throws when Last.fm cannot be reached. */
export async function testLastFmKey(apiKey: string): Promise<LastFmKeyState> {
    try {
        const { data } = await axios.get<unknown>(LASTFM_API_URL, {
            params: {
                method: "artist.getinfo",
                artist: "The Beatles",
                api_key: apiKey,
                format: "json",
            },
            timeout: 5000,
            maxRedirects: 0,
        });
        return readState(data);
    } catch (error) {
        if (isProRequired(error)) return "needsPro";
        throw error;
    }
}
