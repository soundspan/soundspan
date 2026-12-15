import type { SlskClient } from "slsk-client";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { rm } from "fs/promises";
import { logger } from "../../utils/logger";
import type { TrackMatch } from "../soulseek";
import { waitForSoulseek } from "./slskSession";

const log = logger.child("SoulseekTransfer");

type TransferOutcome =
    | { kind: "complete" }
    | { kind: "timeout" }
    | { kind: "start-error"; error: unknown }
    | { kind: "failed"; error: unknown };

interface TransferOptions {
    tempPath: string;
    timeout: number;
    signal?: AbortSignal;
}

/** Stage one batch attempt next to its validated final path for an atomic rename. */
export function batchPartialPath(finalPath: string): string {
    return path.join(
        path.dirname(finalPath),
        ".soundspan-" + randomUUID() + ".part",
    );
}

/** Release a partial transfer without echoing disk errors or media paths. */
export async function removePartialFile(tempPath: string): Promise<void> {
    try {
        await rm(tempPath, { force: true });
    } catch {
        log.warn("Could not remove the incomplete transfer");
    }
}

async function collectTransfer(
    client: SlskClient,
    match: TrackMatch,
    tempPath: string,
    signal: AbortSignal,
): Promise<TransferOutcome> {
    let transfer: ReturnType<SlskClient["download"]>;
    try {
        transfer = client.download({
            user: match.username,
            file: match.fullPath,
            size: match.size,
            path: tempPath,
            signal,
        });
    } catch (error) {
        return { kind: "start-error", error };
    }
    await transfer;
    return { kind: "complete" };
}

/** Abort the SDK transfer at the attempt deadline or when its batch stops. */
export async function runTrackTransfer(
    client: SlskClient,
    match: TrackMatch,
    { tempPath, timeout, signal: parent }: TransferOptions,
): Promise<TransferOutcome> {
    parent?.throwIfAborted();
    const deadline = new AbortController();
    const signal = parent
        ? AbortSignal.any([parent, deadline.signal])
        : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), timeout);
    let abandoned = false;
    try {
        return await waitForSoulseek(signal, () =>
            collectTransfer(client, match, tempPath, signal).finally(() => {
                // The SDK can finish a disk write after cancellation. Only
                // batch attempts own a private path safe for late removal.
                if (abandoned) return removePartialFile(tempPath);
            }),
        );
    } catch (error) {
        abandoned = !!parent && signal.aborted;
        parent?.throwIfAborted();
        return deadline.signal.aborted
            ? { kind: "timeout" }
            : { kind: "failed", error };
    } finally {
        clearTimeout(timer);
    }
}
