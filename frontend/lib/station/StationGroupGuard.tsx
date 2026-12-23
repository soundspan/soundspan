"use client";

import { useEffect } from "react";
import { useListenTogether } from "@/lib/listen-together-context";
import { useStation } from "./station-context";

/** End the personal station when the listener joins or starts a group. */
export function StationGroupGuard() {
    const { isInGroup } = useListenTogether();
    const { stop } = useStation();
    useEffect(() => {
        if (isInGroup) stop();
    }, [isInGroup, stop]);
    return null;
}
