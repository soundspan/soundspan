import type { Client } from "pg";
import { recheckTrackLinks } from "../src/services/trackLinkRecheck";
import { trackReconciliationService } from "../src/services/trackReconciliation";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const withPostgres = integrationUrl && name ? describe : describe.skip;

const TITLE = "Glass Tide";
const LANTERNS = "The Lanterns";
const HARBORS = "The Harbors";

interface Song {
    artist: string;
    duration?: number;
    isrc?: string;
}
interface Link {
    library?: Song;
    tidal?: Song;
    youtube?: Song;
    source?: string;
    confidence?: number;
}

let tidalNumber = 1_000;

async function addLibrarySong(id: string, song: Song): Promise<string> {
    const artist = await prisma.artist.create({
        data: { mbid: `mbid-${id}`, name: song.artist },
    });
    const album = await prisma.album.create({
        data: {
            rgMbid: `rg-${id}`,
            artistId: artist.id,
            title: "Shorelines",
            primaryType: "Album",
        },
    });
    const track = await prisma.track.create({
        data: {
            id: `${id}-library`,
            albumId: album.id,
            title: TITLE,
            trackNo: 1,
            duration: song.duration ?? 200,
            filePath: `/music/${id}.flac`,
            fileModified: new Date(0),
            fileSize: 1n,
            isrc: song.isrc,
        },
    });
    return track.id;
}

function toProviderSong(song: Song) {
    return {
        title: TITLE,
        artist: song.artist,
        album: "Shorelines",
        duration: song.duration ?? 200,
    };
}

async function addLink(id: string, link: Link): Promise<void> {
    const trackId = link.library && (await addLibrarySong(id, link.library));
    const tidal =
        link.tidal &&
        (await prisma.trackTidal.create({
            data: {
                ...toProviderSong(link.tidal),
                id: `${id}-tidal`,
                tidalId: (tidalNumber += 1),
                isrc: link.tidal.isrc,
            },
        }));
    const youtube =
        link.youtube &&
        (await prisma.trackYtMusic.create({
            data: {
                ...toProviderSong(link.youtube),
                id: `${id}-youtube`,
                videoId: `video-${id}`,
            },
        }));
    await prisma.trackMapping.create({
        data: {
            id,
            trackId,
            trackTidalId: tidal?.id,
            trackYtMusicId: youtube?.id,
            confidence: link.confidence ?? 0.85,
            source: link.source ?? "gap-fill",
        },
    });
}

/** The songs that an active link joins, such as `library+tidal`. */
async function joined(id: string): Promise<string> {
    const row = await prisma.trackMapping.findUniqueOrThrow({ where: { id } });
    const keys = [row.trackId, row.trackTidalId, row.trackYtMusicId]
        .flatMap((key) => key?.split("-").at(-1) ?? [])
        .join("+");
    return row.stale ? `stale ${keys}` : keys;
}

withPostgres("recheck of song links in PostgreSQL", () => {
    let admin: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, name!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });

    afterEach(async () => {
        await prisma.trackMapping.deleteMany();
        await prisma.trackTidal.deleteMany();
        await prisma.trackYtMusic.deleteMany();
        await prisma.artist.deleteMany();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("releases only automatic links between different artists", async () => {
        const wrong = {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
        };
        await addLink("a-gapfill", wrong);
        await addLink("b-import", { ...wrong, source: "import-match" });
        await addLink("c-manual", { ...wrong, source: "manual" });
        await addLink("d-isrc", { ...wrong, source: "isrc" });
        await addLink("e-federation", { ...wrong, source: "federation" });
        await addLink("f-correct", {
            library: { artist: LANTERNS },
            tidal: { artist: "Lanterns" },
        });
        await addLink("g-same-isrc", {
            library: { artist: LANTERNS, isrc: "ZZAAA2600001" },
            tidal: { artist: HARBORS, isrc: "ZZAAA2600001" },
        });
        await addLink("h-various", {
            library: { artist: "Various Artists" },
            youtube: { artist: HARBORS },
        });
        await addLink("i-other-length", {
            library: { artist: LANTERNS },
            tidal: { artist: LANTERNS, duration: 300 },
        });
        await addLink("j-remote", { tidal: { artist: HARBORS } });

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            checked: 6,
            released: 2,
            retired: 0,
            failed: 0,
            nextCursor: null,
        });
        expect(await joined("a-gapfill")).toBe("tidal");
        expect(await joined("b-import")).toBe("tidal");
        for (const kept of ["c-manual", "d-isrc", "e-federation"])
            expect(await joined(kept)).toBe("library+tidal");
        for (const kept of ["f-correct", "g-same-isrc", "i-other-length"])
            expect(await joined(kept)).toBe("library+tidal");
        expect(await joined("h-various")).toBe("library+youtube");
        expect(await prisma.trackMapping.count()).toBe(10);
        expect(await prisma.trackTidal.count()).toBe(9);

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 0,
            retired: 0,
        });
    });

    it("separates only the song that does not fit", async () => {
        const song = (artist: string) => ({ artist });
        await addLink("a-tidal", {
            library: song(LANTERNS),
            tidal: song(HARBORS),
            youtube: song(LANTERNS),
        });
        await addLink("b-youtube", {
            library: song(LANTERNS),
            tidal: song(LANTERNS),
            youtube: song(HARBORS),
        });
        await addLink("c-library", {
            library: song(LANTERNS),
            tidal: song(HARBORS),
            youtube: song(HARBORS),
        });
        await addLink("d-all", {
            library: song(LANTERNS),
            tidal: song(HARBORS),
            youtube: song("Mira Holt"),
        });
        await addLink("e-providers", {
            tidal: song(HARBORS),
            youtube: song("Mira Holt"),
        });

        await addLink("f-various", {
            library: song("Various Artists"),
            tidal: song(HARBORS),
            youtube: song("Mira Holt"),
        });
        await addLink("g-various-isrc", {
            library: { artist: "Various Artists", isrc: "ZZAAA2600009" },
            tidal: { artist: HARBORS, isrc: "ZZAAA2600009" },
            youtube: song("Mira Holt"),
        });

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 7,
        });
        expect(await joined("f-various")).toBe("library+youtube");
        expect(await joined("g-various-isrc")).toBe("library+tidal");
        expect(await joined("a-tidal")).toBe("library+youtube");
        expect(await joined("b-youtube")).toBe("library+tidal");
        expect(await joined("c-library")).toBe("tidal+youtube");
        expect(await joined("d-all")).toBe("youtube");
        expect(await joined("e-providers")).toBe("youtube");

        // The separated songs have their own row at once, and nothing relinks.
        await trackReconciliationService.reconcile();
        const active = await prisma.trackMapping.findMany({
            where: { stale: false },
            select: { trackId: true, trackTidalId: true },
        });
        expect(active).toHaveLength(13);
        for (const separated of ["a-tidal", "d-all", "e-providers"])
            expect(active).toContainEqual({
                trackId: null,
                trackTidalId: `${separated}-tidal`,
            });
        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 0,
        });
    });

    it("retires a wrong link whose songs another link already joins", async () => {
        await addLink("a-wrong", {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
        });
        await prisma.trackMapping.create({
            data: {
                id: "b-own",
                trackTidalId: "a-wrong-tidal",
                confidence: 1,
                source: "gap-fill",
            },
        });

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 0,
            retired: 1,
            failed: 0,
        });
        expect(await joined("a-wrong")).toBe("stale library+tidal");
        expect(await joined("b-own")).toBe("tidal");
        await expect(recheckTrackLinks()).resolves.toMatchObject({
            checked: 0,
            retired: 0,
        });
    });

    it("keeps a row for the song that leaves a retired link", async () => {
        await addLink("a", {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
            youtube: { artist: LANTERNS },
        });
        await prisma.trackMapping.create({
            data: {
                trackId: "a-library",
                trackYtMusicId: "a-youtube",
                confidence: 1,
                source: "gap-fill",
            },
        });

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            retired: 1,
        });
        expect(
            await prisma.trackMapping.count({
                where: {
                    trackId: null,
                    trackTidalId: "a-tidal",
                    trackYtMusicId: null,
                    stale: false,
                },
            }),
        ).toBe(1);
    });

    it("adds no weaker link for a song that another link joins correctly", async () => {
        // The TIDAL song leaves the first link and remains alone in the second.
        await addLink("a-three", {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
            youtube: { artist: LANTERNS },
        });
        await addLink("b-alone", {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
        });
        for (const id of ["a-three", "b-alone"]) {
            await prisma.trackMapping.create({
                data: {
                    trackId: await addLibrarySong(`${id}-right`, {
                        artist: HARBORS,
                    }),
                    trackTidalId: `${id}-tidal`,
                    confidence: 0.9,
                    source: "manual",
                },
            });
        }

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            released: 1,
            retired: 1,
        });
        expect(await joined("a-three")).toBe("library+youtube");
        expect(await joined("b-alone")).toBe("stale library+tidal");
        for (const id of ["a-three", "b-alone"]) {
            const active = await prisma.trackMapping.findMany({
                where: { trackTidalId: `${id}-tidal`, stale: false },
                select: { trackId: true },
            });
            expect(active).toEqual([{ trackId: `${id}-right-library` }]);
        }
    });

    it("keeps the finished part of an interrupted run and continues", async () => {
        for (const id of ["a", "b", "c"])
            await addLink(id, {
                library: { artist: LANTERNS },
                tidal: { artist: HARBORS },
            });
        const cancelled = new AbortController();
        const change = jest
            .spyOn(prisma, "$transaction")
            .mockImplementationOnce(((run: never) => {
                cancelled.abort(new Error("shutdown"));
                change.mockRestore();
                return prisma.$transaction(run);
            }) as never);

        await expect(
            recheckTrackLinks({ signal: cancelled.signal }),
        ).rejects.toThrow("shutdown");
        expect(await joined("a")).toBe("tidal");
        expect(await joined("b")).toBe("library+tidal");

        const next = await recheckTrackLinks({ maxRows: 1 });
        expect(next).toMatchObject({ released: 1, nextCursor: "b" });
        await expect(
            recheckTrackLinks({ startAfter: "b" }),
        ).resolves.toMatchObject({ released: 1, nextCursor: null });
        expect(await joined("c")).toBe("tidal");
    });

    it("continues after the deadline instead of starting again", async () => {
        for (const id of ["a", "b"])
            await addLink(id, {
                library: { artist: LANTERNS },
                tidal: { artist: HARBORS },
            });
        const now = Date.now();
        const clock = jest
            .spyOn(Date, "now")
            .mockReturnValueOnce(now)
            .mockReturnValue(now + 24 * 60 * 60 * 1_000);
        const late = await recheckTrackLinks();
        clock.mockRestore();

        expect(late).toMatchObject({ checked: 1, nextCursor: "a" });
        expect(await joined("b")).toBe("library+tidal");
        await expect(
            recheckTrackLinks({ startAfter: "a" }),
        ).resolves.toMatchObject({ released: 1, nextCursor: null });
    });

    it.each([
        [
            "confirms",
            () =>
                prisma.trackMapping.update({
                    where: { id: "a" },
                    data: { source: "manual" },
                }),
        ],
        [
            "corrects",
            () =>
                prisma.trackTidal.update({
                    where: { id: "a-tidal" },
                    data: { artist: LANTERNS },
                }),
        ],
    ])("leaves a link that somebody %s during the check", async (_, change) => {
        await addLink("a", {
            library: { artist: LANTERNS },
            tidal: { artist: HARBORS },
        });
        const findMany = prisma.trackMapping.findMany.bind(prisma.trackMapping);
        const read = jest
            .spyOn(prisma.trackMapping, "findMany")
            .mockImplementationOnce((async (args: never) => {
                const rows = await findMany(args);
                await change();
                return rows;
            }) as never);

        await expect(recheckTrackLinks()).resolves.toMatchObject({
            checked: 1,
            released: 0,
        });
        read.mockRestore();
        expect(await joined("a")).toBe("library+tidal");
    });

    it("does not link a library song that fits only the TIDAL song", async () => {
        await addLibrarySong("mira", { artist: "Mira Holt" });
        await addLink("a", {
            tidal: { artist: "Mira Holt & Dex Orlo" },
            youtube: { artist: "Dex Orlo" },
        });

        await trackReconciliationService.reconcile();
        expect(await joined("a")).toBe("tidal+youtube");
    });

    it("does not link a streamed song to a library song of another artist", async () => {
        await addLibrarySong("other", { artist: HARBORS });
        await addLink("a", { tidal: { artist: LANTERNS } });

        await trackReconciliationService.reconcile();
        expect(await joined("a")).toBe("tidal");

        await addLibrarySong("own", { artist: "Lanterns" });
        await trackReconciliationService.reconcile();
        const row = await prisma.trackMapping.findUniqueOrThrow({
            where: { id: "a" },
        });
        expect(row.trackId).toBe("own-library");
    });
});
