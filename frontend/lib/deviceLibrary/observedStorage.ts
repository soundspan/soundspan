import type { DeviceStorage } from "./storage";

/**
 * Reports every operation that can change which files are saved, for any
 * account. The offline page depends on it, so no caller has to remember it.
 */
export function observeFileChanges(
    storage: DeviceStorage,
    onChange: () => void,
): DeviceStorage {
    const reported =
        <Args extends unknown[], Result>(
            change: (...args: Args) => Promise<Result>,
        ) =>
        async (...args: Args): Promise<Result> => {
            const result = await change(...args);
            onChange();
            return result;
        };
    return {
        ...storage,
        commitFile: reported(storage.commitFile),
        deleteTracks: reported(storage.deleteTracks),
        deleteScope: reported(storage.deleteScope),
        sweep: reported(storage.sweep),
    };
}
