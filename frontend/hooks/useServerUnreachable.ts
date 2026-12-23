import { useSyncExternalStore } from "react";
import {
    isServerUnreachable,
    subscribeToConnection,
} from "@/lib/deviceLibrary/connection";

/** Follows whether an action that needs the server can succeed. */
export function useServerUnreachable(): boolean {
    return useSyncExternalStore(
        subscribeToConnection,
        isServerUnreachable,
        () => false,
    );
}
