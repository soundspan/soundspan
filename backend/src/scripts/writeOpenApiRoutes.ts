import { writeFileSync } from "node:fs";
import { join } from "node:path";
import swaggerJsdoc from "swagger-jsdoc";
import {
    COMPILED_ROUTE_DOCS_FILE,
    ROUTE_SOURCE_GLOBS,
} from "../config/openApiSources";

const OUTPUT_PATH = join(
    __dirname,
    "../../dist/config",
    COMPILED_ROUTE_DOCS_FILE,
);

interface RouteDocs {
    paths: Record<string, unknown>;
    components: Record<string, unknown>;
    tags: unknown[];
}

/** Collect the documentation of all routes. Fails on invalid or missing docs. */
export function collectRouteDocs(sources = ROUTE_SOURCE_GLOBS): RouteDocs {
    const { paths, components, tags } = swaggerJsdoc({
        definition: { openapi: "3.0.0", info: { title: "", version: "" } },
        apis: sources,
        failOnErrors: true,
    }) as RouteDocs;
    if (Object.keys(paths).length === 0) {
        throw new Error(`No documented routes in ${sources.join(", ")}`);
    }
    return { paths, components, tags };
}

if (require.main === module) {
    const docs = collectRouteDocs();
    writeFileSync(OUTPUT_PATH, JSON.stringify(docs));
    console.log(
        `writeOpenApiRoutes: ${Object.keys(docs.paths).length} documented paths.`,
    );
}
