/**
 * Only the later mount in index.ts may serve these paths, guarded by
 * requireQueueDashboardAccess. Without that mount they fall through to 404.
 * Match Express's case-insensitive, non-strict session route on req.path.
 */
export function isQueueDashboardPath(path: string): boolean {
    return (
        /^\/queues(?:\/|$)/i.test(path) &&
        !/^\/queues\/session\/?$/i.test(path) &&
        !/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path)
    );
}
