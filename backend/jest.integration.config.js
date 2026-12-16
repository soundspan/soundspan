// Exercise the same ESM dependencies (including p-limit) as the unit suites.
const unit = require("./jest.config.js");

/** @type {import('jest').Config} */
module.exports = {
    preset: "ts-jest",
    transformIgnorePatterns: unit.transformIgnorePatterns,
    transform: {
        ...unit.transform,
        "^.+\\.ts$": [
            "ts-jest",
            { tsconfig: "<rootDir>/tsconfig.integration.json" },
        ],
    },
    testEnvironment: "node",
    roots: ["<rootDir>/tests-integration"],
    testMatch: ["**/*.integration.test.ts"],
    testPathIgnorePatterns: ["\\.scale\\.integration\\.test\\.ts$"],
    setupFiles: ["<rootDir>/tests-integration/setupEnv.ts"],
    clearMocks: true,
    maxWorkers: 1,
    testTimeout: 120_000,
};
