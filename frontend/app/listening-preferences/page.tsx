"use client";

import { GradientSpinner } from "@/components/ui/GradientSpinner";
import { ListeningPreferencesView } from "@/features/listening-preferences/components/ListeningPreferencesView";
import { useAuth } from "@/lib/auth-context";

/** Listening preferences for the signed-in account. */
export default function ListeningPreferencesPage() {
    const { user, isAuthenticated, isLoading } = useAuth();
    if (isLoading) {
        return (
            <div className="flex min-h-screen items-center justify-center">
                <GradientSpinner size="md" />
            </div>
        );
    }
    if (!isAuthenticated || !user) return null;
    // Search text and previews belong to one account.
    return <ListeningPreferencesView key={user.id} userId={user.id} />;
}
