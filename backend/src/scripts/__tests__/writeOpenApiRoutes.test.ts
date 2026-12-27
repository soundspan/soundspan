import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

    test("glob characters of the install directory stay out of the pattern", () => {
        const install = join(directory, "[dev]");
        const cwd = jest.spyOn(process, "cwd").mockReturnValue(install);
        const [source] = resolveOpenApiSources(join(install, "swagger.js"));
        cwd.mockRestore();

        expect(source).toBe(COMPILED_ROUTE_DOCS_FILE);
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
