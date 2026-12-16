import { withPrismaRetry } from "./prismaRetry";

// Only the model reads used by Discover Weekly and Spotify import are eligible.
// Root operations, including transactions, own their own failure policies.
const READS = new Set([
    "findFirst",
    "findUnique",
    "findMany",
    "count",
    "aggregate",
]);
type Read = () => Promise<unknown>;

function boundMember(target: object, key: PropertyKey): unknown {
    const member: unknown = Reflect.get(target, key, target);
    return typeof member === "function" ? member.bind(target) : member;
}

function beginRead(read: Read): Promise<unknown> {
    try {
        return read();
    } catch (error) {
        return Promise.reject(error);
    }
}

function retryRead(label: string, read: Read) {
    const first = beginRead(read);
    let initial = true;
    let pending: Promise<unknown> | undefined;
    const consume = () =>
        (pending ??= withPrismaRetry(label, () => {
            if (!initial) return read();
            initial = false;
            return first;
        }));

    // Ordinary promises are already running. Observe them immediately.
    if (first?.[Symbol.toStringTag] !== "PrismaPromise") return consume();

    // Prisma owns deferred execution inside a batch. Only standalone promise
    // observers opt into retries and they all share the same attempt sequence.
    return new Proxy(first, {
        get(query, key) {
            if (key !== "then" && key !== "catch" && key !== "finally") {
                return boundMember(query, key);
            }
            return (...args: unknown[]) => {
                const result = consume();
                return Reflect.apply(result[key], result, args);
            };
        },
    });
}

function wrapModel(delegate: object, label: string) {
    return new Proxy(delegate, {
        get(target, key) {
            const member = boundMember(target, key);
            if (
                typeof member !== "function" ||
                typeof key !== "string" ||
                !READS.has(key)
            ) {
                return member;
            }
            return (...args: unknown[]) =>
                retryRead(`${label}.${key}`, () => member(...args));
        },
    });
}

/**
 * Share the standalone read policy for Discover Weekly and Spotify import.
 * Keep native transactions, writes and unknown operations on the original
 * receiver. A lost reply gives no assurance that a write did not commit.
 */
export function createPrismaRetryProxy<T extends object>(
    client: T,
    namespace: string,
): T {
    return new Proxy(client, {
        get(target, key) {
            const member = boundMember(target, key);
            if (
                typeof key !== "string" ||
                key.startsWith("$") ||
                !member ||
                typeof member !== "object"
            )
                return member;
            return wrapModel(member, `${namespace}.${key}`);
        },
    });
}
