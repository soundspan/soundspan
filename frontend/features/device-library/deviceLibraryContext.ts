import { createContext, useContext } from "react";

/** What happens to saved music at sign-out. Null keeps the listener signed in. */
export type SignOutChoice = "remove" | "keep" | null;

/** Why the listener has to choose. */
export type SignOutQuestion = "music" | "unknown";

interface DeviceLibraryContextValue {
    artwork: ReadonlyMap<string, string>;
    /** Resolves at once when this device has no saved music. */
    confirmSignOut: () => Promise<SignOutChoice>;
}

/** Provided by DeviceLibraryProvider. The default has no saved music. */
export const DeviceLibraryContext = createContext<DeviceLibraryContextValue>({
    artwork: new Map(),
    confirmSignOut: async () => "keep",
});

/** Object URLs of saved covers, by cover id. */
export function useDeviceArtwork(): ReadonlyMap<string, string> {
    return useContext(DeviceLibraryContext).artwork;
}

/** Asks what to do with saved music before a sign-out. */
export function useConfirmSignOut(): () => Promise<SignOutChoice> {
    return useContext(DeviceLibraryContext).confirmSignOut;
}
