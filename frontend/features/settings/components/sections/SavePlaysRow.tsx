"use client";

import { useRequestsFeature } from "@/hooks/useMusicRequests";
import { SettingsRow, SettingsToggle } from "../ui";

interface SavePlaysRowProps {
    id: string;
    checked: boolean;
    description: string;
    onChange: (checked: boolean) => void;
}

const REQUESTS_OFF_HINT =
    "Unavailable while music requests are turned off on this server.";

/** Toggle that saves the songs users finish, through the request queue. */
export function SavePlaysRow({
    id,
    checked,
    description,
    onChange,
}: SavePlaysRowProps) {
    const requests = useRequestsFeature();
    return (
        <SettingsRow
            label="Save songs users play"
            htmlFor={id}
            description={requests.off ? REQUESTS_OFF_HINT : description}
        >
            <SettingsToggle
                id={id}
                checked={checked && !requests.off}
                onChange={onChange}
                disabled={requests.off}
            />
        </SettingsRow>
    );
}
