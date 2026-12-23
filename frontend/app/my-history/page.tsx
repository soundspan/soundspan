"use client";

import { Suspense, useEffect } from "react";
import { useRouter } from "next/navigation";
import { MyHistoryView } from "@/features/history/components/MyHistoryView";
import { useAuth } from "@/lib/auth-context";

/** Private play history of the signed-in listener. */
export default function MyHistoryPage() {
    const router = useRouter();
    const { isAuthenticated } = useAuth();

    useEffect(() => {
        if (!isAuthenticated) router.push("/login");
    }, [isAuthenticated, router]);

    if (!isAuthenticated) return null;
    return (
        <Suspense fallback={null}>
            <MyHistoryView />
        </Suspense>
    );
}
