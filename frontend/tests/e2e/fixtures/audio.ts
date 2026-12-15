/** Thirty seconds of silent 8-bit mono PCM for native playback and preload. */
export const silence = Buffer.concat([
    Buffer.from(
        "UklGRqSpAwBXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YYCpAwA=",
        "base64",
    ),
    Buffer.alloc(30 * 8000, 128),
]);
