import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import {
    sendFileFromRoot,
    sendFileFromRootIfPresent,
} from "../sendFileFromRoot";

describe("sendFileFromRoot", () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(
            path.join(os.tmpdir(), "soundspan-send-file-"),
        );
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it("serves an image when the configured root contains a dotfile segment", async () => {
        const rootDir = path.join(tempDir, ".appdata", "covers");
        const filePath = path.join(rootDir, "browse", "thumbnail.img");
        const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, imageBytes);

        const app = express();
        app.get("/image", (_req, res) => {
            sendFileFromRoot(res, filePath, rootDir, {
                headers: { "Content-Type": "image/jpeg" },
            });
        });

        const response = await request(app).get("/image");

        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toMatch(/^image\/jpeg\b/);
        expect(response.body).toEqual(imageBytes);
    });

    it("refuses to serve a file outside the configured root", async () => {
        const rootDir = path.join(tempDir, ".appdata", "covers");
        const secretPath = path.join(tempDir, "secret.txt");
        fs.mkdirSync(rootDir, { recursive: true });
        fs.writeFileSync(secretPath, "must-not-leak");

        const app = express();
        app.get("/escape", (_req, res) => {
            sendFileFromRoot(res, secretPath, rootDir);
        });

        const response = await request(app).get("/escape");

        expect(response.status).toBe(404);
        expect(response.text).not.toContain("must-not-leak");
    });

    describe("sendFileFromRootIfPresent", () => {
        const headers = {
            "Cache-Control": "public",
            "Content-Type": "image/png",
        };

        /** Answers with the outcome when the file itself was not sent. */
        function createApp(filePath: string) {
            const app = express();
            app.get("/image", async (_req, res) => {
                res.set("X-Earlier", "kept");
                const outcome = await sendFileFromRootIfPresent(
                    res,
                    filePath,
                    tempDir,
                    headers,
                ).catch((error: NodeJS.ErrnoException) => error.code);
                if (!res.headersSent) res.json({ outcome });
            });
            return app;
        }

        it("sends a present file with the given headers", async () => {
            const filePath = path.join(tempDir, "present.img");
            fs.writeFileSync(filePath, "image");

            const response = await request(createApp(filePath)).get("/image");

            expect(response.status).toBe(200);
            expect(response.headers).toMatchObject({
                "cache-control": "public",
                "content-type": "image/png",
            });
            expect(response.body.toString()).toBe("image");
        });

        it("leaves the response clean when the file is missing", async () => {
            const response = await request(
                createApp(path.join(tempDir, "missing.img")),
            ).get("/image");

            expect(response.status).toBe(200);
            expect(response.body).toEqual({ outcome: false });
            expect(response.headers["x-earlier"]).toBe("kept");
            expect(response.headers["cache-control"]).toBeUndefined();
        });

        it("leaves the response clean when the file disappears before it is opened", async () => {
            const filePath = path.join(tempDir, "evicted.img");
            fs.writeFileSync(filePath, "image");
            const createReadStream = fs.createReadStream;
            const open = jest
                .spyOn(fs, "createReadStream")
                .mockImplementationOnce((target, options) => {
                    fs.rmSync(filePath);
                    return createReadStream(target, options);
                });

            const response = await request(createApp(filePath))
                .get("/image")
                .set("Range", "bytes=0-1");
            open.mockRestore();

            expect(response.status).toBe(200);
            expect(response.body).toEqual({ outcome: false });
            expect(response.headers["content-range"]).toBeUndefined();
            expect(response.headers["last-modified"]).toBeUndefined();
        });

        it("rejects a failure other than a missing file", async () => {
            const directory = path.join(tempDir, "directory");
            fs.mkdirSync(directory);

            const response = await request(createApp(directory)).get("/image");

            expect(response.body).toEqual({ outcome: "EISDIR" });
        });
    });
});
