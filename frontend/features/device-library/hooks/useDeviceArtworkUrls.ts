import { useEffect, useState } from "react";
import { readDeviceArtwork } from "@/lib/deviceLibrary/runtime";

const NO_ARTWORK: ReadonlyMap<string, string> = new Map();

/**
 * Object URLs of saved artwork, by cover id. They come from the account's own
 * storage and work without the server.
 */
export function useDeviceArtworkUrls(
    scope: string | null,
    fileCount: number,
    artworkVersion: number,
): ReadonlyMap<string, string> {
    const [urls, setUrls] = useState(NO_ARTWORK);

    useEffect(() => {
        if (!scope) return;
        let isActive = true;
        let created: string[] = [];
        void readDeviceArtwork(scope)
            .then((images) => {
                if (!isActive) return;
                const entries = [...images].map(
                    ([coverId, image]) =>
                        [coverId, URL.createObjectURL(image)] as const,
                );
                created = entries.map(([, url]) => url);
                setUrls(new Map(entries));
            })
            .catch(() => undefined);
        return () => {
            isActive = false;
            setUrls(NO_ARTWORK);
            created.forEach((url) => URL.revokeObjectURL(url));
        };
        // Covers arrive after their files. Another tab reports only the files.
    }, [scope, fileCount, artworkVersion]);

    return urls;
}
