import Link from "next/link";
import { SettingsRow } from "../ui";

/** Links the account settings to the listening preferences page. */
export function ListeningPreferencesRow() {
    return (
        <SettingsRow
            label="Listening preferences"
            description="Artists and genres that shape your first recommendations. Only you can see them."
        >
            <Link
                href="/listening-preferences"
                aria-label="Edit listening preferences"
                className="inline-flex min-h-10 items-center rounded-full border border-white/10 bg-surface-hover px-4 text-sm text-white transition-colors hover:bg-white/10"
            >
                Edit
            </Link>
        </SettingsRow>
    );
}
