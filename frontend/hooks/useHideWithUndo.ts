import {
    useMutation,
    useQueryClient,
    type QueryClient,
    type QueryKey,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";

interface HideWithUndoOptions<T> {
    hide: (item: T) => Promise<unknown>;
    unhide: (item: T) => Promise<unknown>;
    nameOf: (item: T) => string;
    /** Every list that can hold the item. */
    listKeys: readonly QueryKey[];
    /** Take the item out of the loaded lists at once. */
    remove: (client: QueryClient, item: T) => void;
}

/**
 * Hide a suggested item for good. The toast offers to undo it. The toast can
 * outlast a sign-out, so a later listener's session is left alone.
 */
export function useHideWithUndo<T>({
    hide,
    unhide,
    nameOf,
    listKeys,
    remove,
}: HideWithUndoOptions<T>) {
    const client = useQueryClient();
    // A list that was read before the change must not arrive after it.
    const dropReads = () =>
        Promise.all(
            listKeys.map((queryKey) => client.cancelQueries({ queryKey })),
        );
    const refresh = async () => {
        await dropReads();
        await Promise.all(
            listKeys.map((queryKey) => client.invalidateQueries({ queryKey })),
        );
    };
    const undo = useMutation({
        mutationFn: unhide,
        networkMode: "always",
        onError: (_error, item: T) =>
            toast.error(`Could not bring back ${nameOf(item)}`),
        onSettled: refresh,
    });
    return useMutation({
        mutationFn: hide,
        networkMode: "always",
        onMutate: () => ({ isCurrent: api.captureSession() }),
        onSuccess: async (_result, item: T, { isCurrent }) => {
            await dropReads();
            if (!isCurrent()) return;
            remove(client, item);
            toast.success(`${nameOf(item)} will not be suggested again`, {
                action: {
                    label: "Undo",
                    onClick: () => {
                        if (isCurrent()) undo.mutate(item);
                    },
                },
            });
        },
        onError: (_error, item: T) =>
            toast.error(`Could not hide ${nameOf(item)}`),
        onSettled: refresh,
    });
}
