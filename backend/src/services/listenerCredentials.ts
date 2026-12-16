import { coalesceInFlightByKey } from "../utils/singleflight";

type Current = () => boolean;
type CredentialOperation = (current: Current) => Promise<boolean>;
type Session = { authenticated: boolean; expiresAt: number };

/** A sign-in attempt may publish once, unless a newer grant or a disconnect wins. */
export interface CredentialAttempt {
    current: Current;
    install: (write: CredentialOperation) => Promise<boolean>;
}

/**
 * Order credential changes per listener inside one API process.
 * Each provider owns its instance. Only connection flags are cached.
 */
export class ListenerCredentials {
    private readonly sessions = new Map<string, Session>();
    private readonly readers = new Map<string, { count: number }>();
    private readonly restoring = new Map<string, Promise<boolean>>();
    private readonly installing = new Map<string, Promise<boolean>>();
    private readonly clearing = new Map<string, Promise<void>>();
    private readonly pending = new Map<string, Set<Promise<unknown>>>();
    private readonly revisions = new Map<string, bigint>();
    private sequence = 0n;

    constructor(
        private readonly now: () => number,
        private readonly cacheLimit: number,
    ) {}

    /** Drop a settled result without detaching pending writes or other listeners. */
    invalidate(userId: string): void {
        this.sessions.delete(userId);
    }

    private remember(userId: string, authenticated: boolean): boolean {
        if (this.cacheLimit <= 0) return authenticated;
        this.invalidate(userId);
        if (this.sessions.size >= this.cacheLimit) {
            const oldest = this.sessions.keys().next();
            if (!oldest.done) this.invalidate(oldest.value);
        }
        this.sessions.set(userId, {
            authenticated,
            expiresAt: this.now() + (authenticated ? 60_000 : 15_000),
        });
        return authenticated;
    }

    private supersede(userId: string, revision: bigint): Current {
        this.revisions.set(userId, revision);
        this.readers.delete(userId);
        this.invalidate(userId);
        return () => this.revisions.get(userId) === revision;
    }

    /** Reserve a change in request order and include it in any subsequent disconnect. */
    async run<T>(
        userId: string,
        start: (current: Current) => Promise<T>,
    ): Promise<T> {
        const clear = this.clearing.get(userId);
        const revision = this.revisions.get(userId);
        // Register waiters before yielding. A second disconnect must retire
        // them, while the first disconnect drains only its original snapshot.
        const begin = () =>
            start(() => this.revisions.get(userId) === revision);
        const operation = clear ? clear.then(begin) : begin();
        const active = this.pending.get(userId) ?? new Set<Promise<unknown>>();
        this.pending.set(userId, active);
        active.add(operation);
        try {
            return await operation;
        } finally {
            active.delete(operation);
            if (!active.size) {
                this.pending.delete(userId);
                if (!this.clearing.has(userId)) this.revisions.delete(userId);
            }
        }
    }

    /** Retire private reads on a connection change without delaying disconnect. */
    async read<T>(
        userId: string,
        load: (current: Current) => Promise<T | null>,
    ): Promise<T | null> {
        if (this.clearing.has(userId) || this.installing.has(userId))
            return null;
        const group = this.readers.get(userId) ?? { count: 0 };
        this.readers.set(userId, group);
        group.count++;
        const current = () => this.readers.get(userId) === group;
        try {
            const result = await load(current);
            return current() ? result : null;
        } finally {
            group.count--;
            if (!group.count && current()) this.readers.delete(userId);
        }
    }

    /** Coalesce lazy restores and refuse to use the previous account during a write. */
    async ensure(
        userId: string,
        restore: CredentialOperation,
    ): Promise<boolean> {
        if (this.installing.has(userId) || this.clearing.has(userId))
            return false;
        const cached = this.sessions.get(userId);
        if (cached && cached.expiresAt > this.now())
            return cached.authenticated;
        this.invalidate(userId);
        return this.run(userId, (current) =>
            coalesceInFlightByKey(this.restoring, userId, async () => {
                if (!current()) return false;
                const connected = await restore(current);
                return current() && this.remember(userId, connected);
            }),
        );
    }

    /** Order successful grants by request start. A pending poll does not retire another sign-in. */
    authorize<T>(
        userId: string,
        begin: (attempt: CredentialAttempt) => Promise<T>,
    ): Promise<T> {
        const ticket = ++this.sequence;
        return this.run(userId, () => {
            const current = () => (this.revisions.get(userId) ?? 0n) < ticket;
            return begin({
                current,
                install: (write) => this.replace(userId, ticket, write),
            });
        });
    }

    private async replace(
        userId: string,
        ticket: bigint,
        write: CredentialOperation,
    ): Promise<boolean> {
        if ((this.revisions.get(userId) ?? 0n) >= ticket) return false;
        const latest = this.supersede(userId, ticket);
        const previous =
            this.installing.get(userId) ?? this.restoring.get(userId);
        const install = Promise.resolve().then(async () => {
            if (previous) await Promise.allSettled([previous]);
            if (!latest()) return false;
            const installed = await write(latest);
            return latest() && this.remember(userId, installed);
        });
        this.installing.set(userId, install);
        try {
            return await install;
        } finally {
            if (this.installing.get(userId) === install)
                this.installing.delete(userId);
        }
    }

    /** Retire pending operations before removing the saved and live credentials once. */
    clear(userId: string, remove: () => Promise<void>): Promise<void> {
        const pending = this.clearing.get(userId);
        this.supersede(userId, ++this.sequence);
        if (pending) return pending;
        const active = [...(this.pending.get(userId) ?? [])];
        return coalesceInFlightByKey(this.clearing, userId, async () => {
            await Promise.allSettled(active);
            await remove();
            this.remember(userId, false);
        }).finally(() => {
            if (!this.pending.has(userId) && !this.clearing.has(userId))
                this.revisions.delete(userId);
        });
    }
}
