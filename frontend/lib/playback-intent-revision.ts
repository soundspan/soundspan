let revision = 0;

/** Record a playback choice made by the listener. Automatic advances do not count. */
export function notePlaybackIntent(): void {
    revision += 1;
}

/** Return a check that stays true until the listener makes another playback choice. */
export function capturePlaybackIntent(): () => boolean {
    const captured = revision;
    return () => captured === revision;
}
