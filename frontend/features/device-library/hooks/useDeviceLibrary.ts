import { useSyncExternalStore } from "react";
import type { DeviceLibraryState } from "@/lib/deviceLibrary/library";
import { deviceLibrary } from "@/lib/deviceLibrary/runtime";

/** Follows the saved music of the signed-in account. */
export function useDeviceLibrary(): DeviceLibraryState {
    return useSyncExternalStore(
        deviceLibrary.subscribe,
        deviceLibrary.getState,
        deviceLibrary.getState,
    );
}
