"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { queryKeys } from "@/lib/queryKeys";
import type { User } from "../../types";
import { SettingsRow, SettingsSelect } from "../ui";

interface AudiobookshelfProgressRowProps {
    userId: string | null;
    onChange: (userId: string | null) => void;
}

const NOBODY = { value: "", label: "Nobody" };

/** List the users. Never show "Nobody" for a saved ID that has no name. */
function buildOptions(
    userId: string | null,
    users: User[] | undefined,
    isError: boolean,
) {
    if (!users)
        return [
            {
                value: userId ?? "",
                label: isError ? "Not available" : "Loading...",
            },
        ];
    const options = users.map(({ id, username }) => ({
        value: id,
        label: username,
    }));
    if (userId && !users.some(({ id }) => id === userId))
        options.push({ value: userId, label: "Deleted user" });
    return [NOBODY, ...options];
}

/** Name the one user whose audiobook progress goes to Audiobookshelf. */
export function AudiobookshelfProgressRow({
    userId,
    onChange,
}: AudiobookshelfProgressRowProps) {
    const { data, isError } = useQuery({
        queryKey: queryKeys.adminUsers(),
        queryFn: () => api.get<User[]>("/auth/users"),
        staleTime: 0,
    });
    // After a failed refresh, an old name can belong to another user.
    const users = isError ? undefined : data;
    return (
        <SettingsRow
            label="Send Progress For"
            htmlFor="abs-progress-user"
            description={
                isError
                    ? "The users could not be loaded. Reload the page to choose one."
                    : "Choose the user who owns this API key. Only their audiobook progress goes to Audiobookshelf."
            }
        >
            <div className="w-36 sm:w-64">
                <SettingsSelect
                    id="abs-progress-user"
                    value={userId ?? ""}
                    onChange={(value) => onChange(value || null)}
                    options={buildOptions(userId, users, isError)}
                    disabled={!users}
                    fullWidth
                />
            </div>
        </SettingsRow>
    );
}
