import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import swaggerJsdoc from "swagger-jsdoc";
import {
    COMPILED_ROUTE_DOCS_FILE,
    resolveOpenApiSources,
} from "../../config/openApiSources";
import { collectRouteDocs } from "../writeOpenApiRoutes";

function describeApi(apis: string[]) {
    return swaggerJsdoc({
        definition: {
            openapi: "3.0.0",
            info: { title: "test", version: "1" },
            components: { schemas: { Error: { type: "object" } } },
        },
        apis,
    });
}

describe("writeOpenApiRoutes", () => {
    let directory: string;

    beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), "soundspan-openapi-"));
    });

    afterEach(() => {
        rmSync(directory, { recursive: true });
    });

    test("compiled output describes the same API as the route source", () => {
        writeFileSync(
            join(directory, COMPILED_ROUTE_DOCS_FILE),
            JSON.stringify(collectRouteDocs()),
        );

        const compiled = describeApi(
            resolveOpenApiSources(join(directory, "swagger.js")),
        );
        const source = describeApi(resolveOpenApiSources("swagger.ts"));

        expect(compiled).toEqual(source);
    });

    test("compiled output is found in a directory with glob characters", () => {
        const install = join(directory, "sound[span] (dev) {a,b}*?");
        mkdirSync(install);
        writeFileSync(
            join(install, COMPILED_ROUTE_DOCS_FILE),
            JSON.stringify({ paths: { "/api/x": { get: {} } } }),
        );

        const description = describeApi(
            resolveOpenApiSources(join(install, "swagger.js")),
        );

        expect(description).toHaveProperty(["paths", "/api/x"]);
    });

    test("fails when no route is documented", () => {
        expect(() => collectRouteDocs([join(directory, "*.ts")])).toThrow(
            "No documented routes",
        );
    });

    test("fails on invalid route documentation", () => {
        writeFileSync(
            join(directory, "broken.ts"),
            "/**\n * @openapi\n * /api/x:\n *   get: [\n */\n",
        );

        expect(() => collectRouteDocs([join(directory, "*.ts")])).toThrow();
    });
});
