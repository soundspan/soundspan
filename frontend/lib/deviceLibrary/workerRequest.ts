/** Sends one message to a worker. Null when it did not answer in time. */
export function askWorker<T>(
    worker: ServiceWorker,
    type: string,
    timeoutMs: number,
): Promise<T | null> {
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve) => {
        const finish = (answer: T | null) => {
            clearTimeout(timer);
            port1.close();
            resolve(answer);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        port1.onmessage = ({ data }) => finish(data);
        worker.postMessage({ type }, [port2]);
    });
}

const CAPABILITY_TIMEOUT_MS = 2_000;

/**
 * True when no worker can store the bearer token of an artwork request. An
 * older worker caches such a request together with its headers, and it stays in
 * control until its update is activated. It does not answer the question.
 */
export async function keepsArtworkPrivate(): Promise<boolean> {
    const worker = navigator.serviceWorker?.controller;
    if (!worker) return true;
    const answer = await askWorker<{ capabilities?: string[] }>(
        worker,
        "GET_CAPABILITIES",
        CAPABILITY_TIMEOUT_MS,
    );
    return answer?.capabilities?.includes("private-artwork") ?? false;
}
