import path from "node:path";

/**
 * Route documentation that the build writes next to the compiled config. The
 * compiler drops some `@openapi` comments, so compiled routes cannot be scanned.
 * The content is JSON; swagger-jsdoc reads it as YAML because of the extension.
 */
export const COMPILED_ROUTE_DOCS_FILE = "openapi-routes.yaml";

/** Route source with `@openapi` comments, relative to the backend directory. */
export const ROUTE_SOURCE_GLOBS = [
    "./src/routes/*.ts",
    "./src/routes/**/!(__tests__)/*.ts",
];

/** Select the documentation input for the module that builds the description. */
export function resolveOpenApiSources(modulePath: string): string[] {
    if (path.extname(modulePath) === ".ts") return ROUTE_SOURCE_GLOBS;
    const file = path.join(path.dirname(modulePath), COMPILED_ROUTE_DOCS_FILE);
    // swagger-jsdoc reads this as a glob pattern, so the install directory needs
    // forward slashes and escaped special characters.
    const pattern = file.split(path.sep).join("/");
    return [pattern.replace(/[\\?*()[\]{}]/g, "\\$&")];
}
