import cors from "cors";
import express from "express";
import request from "supertest";
import {
    filterPreflightHeaders,
    restrictCorsPreflight,
} from "../corsPreflight";

describe("filterPreflightHeaders", () => {
    const first63 = Array.from({ length: 63 }, (_, i) => `X-Test-${i}`);

    it.each([
        [
            " Authorization , x-forwarded-host , X-Forwarded-For, Authorization , Content-Type ",
            "Authorization, Authorization, Content-Type",
        ],
        [
            " Forwarded, X-Real-IP, x-forwarded-proto, X-Forwarded-Port, x-forwarded-custom",
            "",
        ],
        [
            "x-forwarded, forwarded-for, x-forwardedhost, x-real-ip-extra",
            "x-forwarded, forwarded-for, x-forwardedhost, x-real-ip-extra",
        ],
        ["", ""],
        [
            [...first63, "X-Last", "X-Overflow"].join(","),
            [...first63, "X-Last"].join(", "),
        ],
        [[...first63, "forwarded", "X-Overflow"].join(","), first63.join(", ")],
    ])("filters %s", (input, expected) => {
        expect(filterPreflightHeaders(input)).toBe(expected);
    });
});

describe("CORS preflight forwarding headers", () => {
    const app = express();
    app.use(restrictCorsPreflight);
    app.use(cors({ origin: "https://client.example", credentials: true }));
    app.get("/", (req, res) => {
        res.json({
            host: req.get("X-Forwarded-Host"),
            requested: req.get("Access-Control-Request-Headers"),
        });
    });

    function preflight(headers: string) {
        return request(app)
            .options("/")
            .set("Origin", "https://client.example")
            .set("Access-Control-Request-Method", "POST")
            .set("Access-Control-Request-Headers", headers)
            .expect(204);
    }

    it("approves only the ordinary headers in a mixed request", async () => {
        await preflight("authorization, x-forwarded-host, content-type").expect(
            "Access-Control-Allow-Headers",
            "authorization, content-type",
        );
    });

    it("omits approval when only a forwarding header was requested", async () => {
        const response = await preflight("x-forwarded-host");
        expect(
            response.headers["access-control-allow-headers"],
        ).toBeUndefined();
    });

    it("preserves authorization alone", async () => {
        await preflight("authorization").expect(
            "Access-Control-Allow-Headers",
            "authorization",
        );
    });

    it("leaves both headers untouched on GET", async () => {
        await request(app)
            .get("/")
            .set("X-Forwarded-Host", "proxy.example")
            .set("Access-Control-Request-Headers", "x-forwarded-host")
            .expect(200, {
                host: "proxy.example",
                requested: "x-forwarded-host",
            });
    });
});
