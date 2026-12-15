let drain = new AbortController();

/** Returns whether this API process is in drain mode and should reject new intake. */
export function getRuntimeDrainState(): boolean {
    return drain.signal.aborted;
}

/** Observe shutdown in both the API and worker roles without polling. */
export function getRuntimeDrainSignal(): AbortSignal {
    return drain.signal;
}

/** Sets drain mode for this process; readiness probes should fail while enabled. */
export function setRuntimeDrainState(value: boolean): void {
    if (value) drain.abort(new Error("Runtime is draining"));
    else if (drain.signal.aborted) drain = new AbortController();
}
