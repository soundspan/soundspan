# AGENTS.md

Repository contract for soundspan.

## Quick Start

1. Read this file for repo rules and conventions.
2. See [CONTRIBUTING.md](CONTRIBUTING.md) for build, test, and PR workflow.
3. If using Claude, also read [CLAUDE.md](CLAUDE.md).

## Source Of Truth

- Follow this file first.
- `CLAUDE.md` is a tool-specific companion. If it disagrees with this file, this file wins.

## Coding Standards & Handbook

- The canonical external engineering-standards baseline for soundspan is the [coding-handbook](https://github.com/BonzTM/coding-handbook) repo (local sibling checkout at `~/git/coding-handbook` when available).
- All contributors and AI agents — including any tools they drive (e.g. codex) — must follow the handbook's language module for the code they touch:
    - `typescript/` for TS/JS (backend, frontend, packages)
    - `python/` for the `services/**` sidecars
- Precedence, so this composes with the rules below:
    1. This AGENTS.md and its repository-specific rules win.
    2. Then the coding-handbook language module.
    3. Then general industry best practice.

    Handbook guidance that conflicts with an explicit rule in this file defers to this file.

- The handbook is the baseline the codebase's enterprise-standards refactor was aligned to; new work must not regress below it.

## Working Rules

- **Read before edit.** Read the full relevant source before making changes. Do not guess at file contents or structure.
- **Smallest safe change.** Make the minimum change that solves the problem. Preserve existing style and conventions. Do not refactor adjacent code, add unsolicited features, or "improve" what wasn't asked for.
- **Test the behavior you change.** A change to observable behavior needs a test that fails without it. Observable behavior is an API response, persisted data, an authorization or security decision, input parsing, concurrency, a migration, or an external integration. Write that test first, then implement until it passes. Cover the negative and error paths at those boundaries. Skipping the test for such a change requires explicit user approval. A refactor that keeps behavior needs no new test; the existing tests are its proof. Non-executable work (docs, config review, planning, workflow governance) is exempt.
- **One home per rule.** Before adding a test, find the suite that already proves the rule and extend it there. Prove database behavior (constraints, locks, transactions, raw SQL) in `backend/tests-integration/`, without a mocked copy in the unit suites. Do not add a test that exists only to raise coverage, that can fail only when its own mocks change, or that pins file layout, module wiring or exact log wording. [`docs/TESTING.md`](docs/TESTING.md#what-to-test) has the details.
- **No invented requirements.** Do not invent product requirements, compatibility guarantees, or migration behavior when the repo does not define them. Surface the decision and wait for direction.
- **Target tests while iterating.** Run only the files and suites relevant to the current change during development, then run the full backend `test:coverage` gate once before opening a PR. Never run two full suites at the same time, because they can use all available RAM.
- **Stop after three failed fixes.** If three attempts to fix one issue fail, stop. Write down what you tried and why it failed, and reassess the cause before you continue. Ask if the cause is still unclear.
- **Prefer small, reviewable changes** over broad cleanup.

## Repository-Specific Rules

- **API boundary:** Use `frontend/lib/api.ts` as the frontend API boundary. No direct `fetch` calls from components.
- **Backend config:** Read env through `backend/src/config.ts`.
- **Database access:** Prefer Prisma for all DB access. Raw SQL (`$queryRaw`/`$executeRaw`) is permitted **only** for the classes of query Prisma cannot express, namely:
    - **pgvector similarity / ANN** — ivfflat probe tuning and `<=>`/`<->` distance ordering over embedding columns (e.g. `backend/src/utils/annQuery.ts`, `backend/src/services/trackEmbeddings.ts`, `backend/src/services/hybridSimilarity.ts`). It covers reads and writes of the embedding column itself, because Prisma cannot select an `Unsupported` type (e.g. `backend/src/workers/umapMaterialization.ts`, `backend/src/services/vibeCalibration.ts`). It also covers the partial ivfflat index of each embedding space in `backend/src/services/embeddingSpaceLifecycle.ts`. Prisma can count embeddings, so counts do not belong here.
    - **PostgreSQL full-text search** — `tsvector`/`to_tsquery`/`ts_rank` ranking and the `pg_trgm` typo fallback (e.g. `backend/src/services/search.ts`).
    - **Row-level & advisory locking** — `FOR UPDATE`, `FOR NO KEY UPDATE` or `FOR SHARE`, with or without `SKIP LOCKED`, and `pg_advisory_*` locks (e.g. `backend/src/services/artistDownloadExpansionJobs.ts`, `backend/src/utils/advisoryLocks.ts`).
    - **Ordered pagination across tables** — one `UNION ALL` id page sorted and paged in SQL when a list merges rows from several tables (e.g. the Library Songs merge of `Track`, `TrackTidal`, and `TrackYtMusic` in `backend/src/services/remoteLibrary/librarySongsPage.ts`). Select only ids and sort keys in the union, then hydrate the rows with Prisma.
    - **Library radio aggregation** — distinct tag values with counts, unnested from tag columns, and track counts per decade of the effective year, over visible tracks. This covers only the listener genre picker in [`backend/src/services/listenerTaste/genreCatalog.ts`](backend/src/services/listenerTaste/genreCatalog.ts) and `buildGenreAggregateQuery` and `buildDecadeAggregateQuery` in [`backend/src/services/libraryRadioCache.ts`](backend/src/services/libraryRadioCache.ts). Use tagged `$queryRaw` with bound parameters and prove the behavior in `backend/tests-integration/`.
    - **Partial genre match in stored tags** — only the genre pools in [`backend/src/services/libraryRadioGenreCandidates.ts`](backend/src/services/libraryRadioGenreCandidates.ts), `selectWorkoutAlbumGenreIds` in [`backend/src/services/libraryRadioStationSelection.ts`](backend/src/services/libraryRadioStationSelection.ts) and the genre fallback of `buildMultiTrackRadio` in [`backend/src/services/libraryRadioBuilder.ts`](backend/src/services/libraryRadioBuilder.ts). Prisma cannot match part of an element in an array or JSON column. Escape listener and tag text with `escapeLikePattern`, select ids instead of track rows and set a limit. Where Prisma can express the filter, use `sampleRadioPoolIds` instead of a sort by `random()`. Verify in [`radioPoolsPostgres.integration.test.ts`](backend/tests-integration/radioPoolsPostgres.integration.test.ts) and [`listenerTasteSelectionPostgres.integration.test.ts`](backend/tests-integration/listenerTasteSelectionPostgres.integration.test.ts).
    - **Computed ranking** — only `findSimilarFeaturesOnly` in [`backend/src/services/hybridSimilarity.ts`](backend/src/services/hybridSimilarity.ts), which sorts by a weighted audio-feature score, and `loadSongsByGenrePageIds` in [`backend/src/routes/subsonic/genreSongPaging.ts`](backend/src/routes/subsonic/genreSongPaging.ts), which sorts by a daily hash. Prisma cannot sort by an expression. Always set a limit. Verify in [`vibeSimilarityPostgres.integration.test.ts`](backend/tests-integration/vibeSimilarityPostgres.integration.test.ts) and [`subsonicBrowsePostgres.integration.test.ts`](backend/tests-integration/subsonicBrowsePostgres.integration.test.ts).
    - **Set-based derived updates** — only `updateArtistCountSet` in [`backend/src/services/artistCountsService.ts`](backend/src/services/artistCountsService.ts), `updateAlbumAggregate` in [`backend/src/services/albumLoudness.ts`](backend/src/services/albumLoudness.ts) and `reindexLockedPlaylistItems` in [`backend/src/routes/subsonic/playlists.ts`](backend/src/routes/subsonic/playlists.ts). Prisma cannot write an aggregate or a window function to rows in one statement. Verify in [`artistCountsPostgres.integration.test.ts`](backend/tests-integration/artistCountsPostgres.integration.test.ts), [`loudnessIntegrityPostgres.integration.test.ts`](backend/tests-integration/loudnessIntegrityPostgres.integration.test.ts) and [`radioPlaylistConcurrencyPostgres.integration.test.ts`](backend/tests-integration/radioPlaylistConcurrencyPostgres.integration.test.ts).
    - **Stale mood assignments** — only `processNewlyAnalyzedTracks` in [`backend/src/workers/moodBucketWorker.ts`](backend/src/workers/moodBucketWorker.ts). Prisma cannot compare an aggregate of one table with a column of another. Verify in [`moodBucketWritesPostgres.integration.test.ts`](backend/tests-integration/moodBucketWritesPostgres.integration.test.ts).
    - **Scan reconciliation candidates** — only `loadScanReconcileCandidates` in [`backend/src/workers/processors/scanReconcileQuery.ts`](backend/src/workers/processors/scanReconcileQuery.ts). Prisma can express it only as one `OR` branch per pattern, a query shape that has exhausted database memory. Bind one `ILIKE ANY` array of at most `SCAN_RECONCILE_PATTERN_CHUNK_SIZE` (100) escaped patterns and set a limit. Verify in [`scanReconcilePostgres.integration.test.ts`](backend/tests-integration/scanReconcilePostgres.integration.test.ts).
    - **Whole-database backup and restore** — catalog introspection, a repeatable-read snapshot export, schema reset, and bulk row loading with foreign keys and triggers suspended (`backend/src/services/backup/`). Every identifier comes from the target database's own catalog or from the code-owned encrypted-column registry checked against it, never from a backup file, and row data is always a bound parameter.
    - **Federation catalog page upserts** — only `upsertFederationArtistPage`, `upsertFederationAlbumPage` and `upsertFederationTrackPage` in [`backend/src/workers/processors/federationSyncPersistence.ts`](backend/src/workers/processors/federationSyncPersistence.ts). Prisma cannot apply distinct per-row changes in a single bulk upsert. Use one tagged `$queryRaw` `INSERT ... ON CONFLICT ... RETURNING` per nonempty group in the page transaction. Keep identifiers static and bind all input. Reject duplicate remote IDs and groups larger than `MAX_PAGE_ITEMS` (500). Check the peer, identities and row count before using returned IDs. Verify insert, full-page replay, conflicts, statement counts and rollback in [`federationCatalogApplyPostgres.integration.test.ts`](backend/tests-integration/federationCatalogApplyPostgres.integration.test.ts). This permission covers only these three statements. The [federation SQL check](docs/TESTING.md#federation-sql) enforces their call sites.
    - **Per-listener play calendar buckets** — only `loadPlayCalendarDays` in [`backend/src/services/listeningStatistics/playCalendarBuckets.ts`](backend/src/services/listeningStatistics/playCalendarBuckets.ts). Prisma cannot group plays by a calendar day in the listener's time zone. Use one tagged `$queryRaw` that always filters by `userId`, converts with `"playedAt" AT TIME ZONE 'UTC' AT TIME ZONE <zone>`, and returns one row per day, never a play. Verify zones, daylight-saving changes and listener scope in [`listeningStatisticsPostgres.integration.test.ts`](backend/tests-integration/listeningStatisticsPostgres.integration.test.ts).
    - **Migration history** — only `findPendingMigrations` in [`backend/src/utils/migrationReadiness.ts`](backend/src/utils/migrationReadiness.ts). Prisma has no model for its own `_prisma_migrations` table. Read it in one transaction that selects the schema of the connection and sets a statement timeout with bound parameters. Verify an empty database, the full chain, unfinished and rolled-back rows, and a missing history in [`migrationReadinessPostgres.integration.test.ts`](backend/tests-integration/migrationReadinessPostgres.integration.test.ts).
    - **Statement and lock timeout** — one transaction-local `SELECT set_config('statement_timeout', ..., true)` that bounds a query permitted above, or the Prisma reads in the same transaction (`backend/src/utils/annQuery.ts`, `backend/src/services/vibeEmbeddingCoverage.ts`, `backend/src/services/listeningStatistics/index.ts`), or the same call for `lock_timeout` before a row lock (`backend/src/services/radioPlaylistService.ts`). Pass the value as a bound parameter. Never set it for the session.
    - **Connection probe** — only `SELECT 1` in `backend/src/index.ts`, `backend/src/worker.ts` and `backend/src/utils/dependencyReadiness.ts`. Prisma has no query without a table.

    Constraints on any permitted raw SQL: use Prisma tagged-template `$queryRaw`/`$executeRaw` so every value is bound as a parameter; **never** `$queryRawUnsafe`/`$executeRawUnsafe` with interpolated external input (dynamic identifiers must come from code-owned allowlists; the only permitted calls create and drop the partial ivfflat index of a validated embedding space); back it with a behavioral test against real PostgreSQL, not a source-text assertion (see Testing below). The one exception is the backup and restore engine: it runs on dedicated `pg` clients because it needs a snapshot transaction, cursors, and DDL, and its dynamic identifiers come from the target database's own catalog or the code-owned encrypted-column registry (quoted with its `quoteIdent` helper) and are only compared against, never taken from, a backup file; every value is still a bound parameter. Anything a Prisma query can express — plain filters, counts, existence checks — must use Prisma, not raw SQL. The [raw SQL check](docs/TESTING.md#raw-sql) compares every call with [`scripts/ci/raw-sql-sites.json`](scripts/ci/raw-sql-sites.json). A new entry here or in that file needs the owner's approval.

- **Logging helpers:** Use shared logging helpers in runtime code, and scope logs with `logger.child("Scope")` rather than ad hoc `[bracket-tag]` message prefixes so scope is a structured field:
    - frontend: `frontend/lib/logger.ts`
    - backend: `backend/src/utils/logger.ts`
    - python sidecars: `services/common/logging_utils.py`
- **Naming & placement conventions:** `camelCase` TypeScript source files; one route module per mounted prefix under `backend/src/routes/` (indexed in `backend/src/routes/README.md`); frontend domain modules live under `frontend/features/<domain>/` and are indexed in `frontend/features/README.md`; scheduled/background processors belong in `backend/src/workers/`. Known drift (colocated vs. tree tests, `components/vibe` placement) is documented in the relevant README rather than silently tolerated — follow the README when extending an area.
- **File-size guardrail:** `scripts/ci/check-file-size.mjs` scans non-test production source under `backend/src`, the frontend `app`/`components`/`features`/`hooks`/`lib` trees, Python files under `services`, and each package's `src` tree. Files over 3,000 lines fail unconditionally. Files over 1,500 lines may not be added or grow beyond the frozen per-file baseline; lower or remove baseline entries as files are split. This root contract is the policy home because the gate spans backend, frontend, sidecars, and packages.
- **Function review:** Follow the [changed-function check](docs/TESTING.md#changed-functions) for hand-written JavaScript, TypeScript and Python. Keep each unit focused. Aim for 30 logical statements. Split larger responsibilities or explain cohesion in review. In production code, over 60 requires a split or an exact documented exception, and existing oversized units cannot grow. In tests, over 60 only asks for a review. Review long physical spans, nesting, expressions and JSX separately.
- **Changelog:** Keep `CHANGELOG.md` updated for user-visible or behavior-changing work.
- **Testing conventions:** Assert on **behavior**, not source text. The source-scraping `*Contract` suites that `readFileSync` a module and `.toContain(...)` a code snippet are **deprecated**: do not add new tests of that shape, and replace an existing one with a behavioral test whenever you touch the code it guards.
- **Docs are timeless:** documentation describes released code as it exists now. No point-in-time framing — "since X.Y.Z", "new/recently", "now/no longer" change-voice, version-scoped or date-stamped headings, issue-number provenance in operator-facing prose. The only exceptions are `docs/UPGRADING*.md` and `docs/release-notes/`, which are inherently point-in-time. Fold new content into each document's timeless structure. Design docs under `docs/designs/` carry a `Status:` marker (`design phase` / `shipped` / `shipped (partial: ...)` / `superseded`) kept current as work lands.
- **Env vars ship on every surface:** a new environment variable lands in one PR across the code default, `.env.example`, `docker-compose.yml` (every backend-code service), `docker-compose.aio.yml`, the Helm chart (values + workload templates + chart README; null default, emit-only-when-set), and `docs/ENVIRONMENT_VARIABLES.md` — plus `ENV_CATEGORIES` in `backend/src/utils/envWriter.ts` when AIO-settings-relevant. `scripts/ci/check-env-docs.mjs` checks the docs and the environment of every Compose container that runs the reading code. It needs an entry that the host can set. It does not check defaults or the Helm chart. Fix a gap, or record it with a reason in `scripts/ci/env-docs-exceptions.mjs`.
- **Documentation coverage:** Exported TypeScript symbols, runtime Python modules, and implemented OpenAPI routes should remain fully documented when touched. **Exemption:** the Subsonic-compatible `/rest` surface (`backend/src/routes/subsonic/`, re-exported through `backend/src/routes/subsonic.ts`) is contract-documented in [`docs/OPENSUBSONIC_COMPATIBILITY.md`](docs/OPENSUBSONIC_COMPATIBILITY.md) instead of per-endpoint OpenAPI annotations; keep that document current in lieu of `@openapi` blocks for `/rest`.

## Local Setup & Pre-PR Verification

There is **no root install** — `backend/`, `frontend/`, and `packages/media-metadata-contract/` are each installed and built on their own. A PR is gated by the CI checks in the table below; reproduce all of them locally before pushing.

### Prerequisites

- **Node.js 26** — every Node-based image and CI job runs Node 26. Match the `.nvmrc` locally. The custom frontend proxy requires Node 24 or newer.
- **npm 9+** — each package commits its own lockfile; use `npm ci` for reproducible installs.
- **Python** — the changed-function check calls `python3` for Python inputs. CI uses Python 3.14. For tests and quality tools, follow the [isolated sidecar environments](docs/TESTING.md#python-sidecars). Run the analyzer tests separately from the streamer and quality environments.

### First-time setup (from the repo root)

```bash
# One command: installs + builds the shared contract FIRST (the backend
# depends on it via a `file:` path that npm symlinks at install time, so
# its dist/ must exist), then installs both apps.
npm run setup        # npm run setup:ci for lockfile-exact installs

# Node version: `.nvmrc` pins 26 for local dev; `engines` in every
# package declares a Node 24 floor.
```

Equivalent manual sequence (what `npm run setup` runs):

```bash
npm --prefix packages/media-metadata-contract install
npm --prefix packages/media-metadata-contract run build
npm --prefix backend install
npm --prefix frontend install
```

> Gotcha: if the backend reports `Cannot find module '@soundspan/media-metadata-contract'`, the contract's `dist/` doesn't exist yet (the symlinked package is present but unbuilt). Build it with `npm --prefix packages/media-metadata-contract run build`.

Install the [Chromium headless shell](docs/TESTING.md#required-chromium-journeys) with `(cd frontend && npm exec -- playwright install --only-shell chromium)`. The required browser suite starts a production Next server on loopback port 41820.

### Reproduce the CI gates locally (run before every PR)

Run **`npm run verify`** for Node and Helm. Run the [Python matrix](docs/TESTING.md#python-sidecars) in separate environments. The `verify:ci` shortcut assumes one Python environment and does not reproduce the interpreter matrix. Run Backend Typecheck and Backend PostgreSQL Integration separately with the commands below.

| CI job (`quality-visibility.yml`) | Blocking?   | Local command                                                                                                   | Catches                                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend Tests + Coverage          | Enforcement | `npm run verify:backend`                                                                                        | backend Jest unit/runtime tests + coverage; CI also fails below the `COVERAGE_*_MIN` floors when `CI_ENFORCE_TEST_GATE` is unset or `true`                                                                                                                                                                                        |
| Backend PostgreSQL Integration    | Enforcement | `npm --prefix backend run test:integration` with a throwaway PostgreSQL and Redis (see Notes)                   | analyzer queue-claim PostgreSQL test, `backend/tests-integration/` typecheck, and the backend real-PostgreSQL and real-Redis Jest suites                                                                                                                                                                                                   |
| Frontend Quality Visibility       | PRs         | `npm run verify:frontend` except the standalone typecheck | ESLint, Next build, unit tests, component tests and required Chromium journeys |
| Python Sidecar Tests (matrix)     | Visibility  | [Per-service pytest commands](docs/TESTING.md#python-sidecars)                                                  | pytest suites for the four `services/*` sidecars                                                                                                                                                                                                                                                                            |
| Python Quality                    | Enforcement | `pytest tests/ -q && pytest services/common/tests -q && npm run verify:python-quality`                                                             | root AIO image hardening, shared sidecar helper tests, ruff lint, ruff format check, mypy (per-service and service tree)                                                                                                                                                                                                                                 |
| Enforcement Gates                 | Enforcement | `npm run verify:gates`                                                                                          | route-error canonicalization + self-test, source-file-size ratchet + self-test, environment-variable documentation/deployment parity ratchet + self-test, source-scrape ratchet + self-test, routes README index + self-test, documentation links and names + self-test, npm override staleness + self-test, infrastructure/release helper tests (`npm run check:infra-release:test`), Dockerfile hygiene, and frontend hardcoded-hex baseline; the companion Enforcement Gates Build job runs `npm run verify:contract`, the federation SQL and changed-function checks with their self-tests, OpenAPI route sync and the repo-wide Prettier format check |
| Backend Typecheck                 | Enforcement | `npm --prefix backend exec -- tsc --noEmit -p backend`                                                          | backend TypeScript checking                                                                                                                                                                                                                                                                                                 |
| Frontend Typecheck                | Enforcement | `npm --prefix frontend run typecheck` (also part of `verify:frontend`)                                          | complete frontend source/test TypeScript checking                                                                                                                                                                                                                                                                           |
| Helm Chart Visibility             | Visibility  | `npm run verify:helm`                                                                                           | chart lint + render assertions                                                                                                                                                                                                                                                                                              |

**Backend Tests + Coverage**, **Backend PostgreSQL Integration**, **Backend Typecheck**, **Frontend Typecheck**, **Python Quality**, **Enforcement Gates**, and **Enforcement Gates Build** do not use `continue-on-error`; a failure always fails the workflow run. **Frontend Quality Visibility** always blocks pull requests. For pushes and manual runs it follows the same rule as Backup Restore Smoke, Python Sidecar Tests and Helm Chart Visibility. Those jobs set `continue-on-error` unless `CI_NON_BLOCKING_TEST_VISIBILITY` is `false`.

Notes:

- **The frontend has two type-check gates.** `next build` checks the Next build graph (`app/`, `lib/`, `components/`, `hooks/`, `features/`), while `npm run typecheck` checks the complete frontend TypeScript project, including standalone `tests/**` files, without reusing incremental state. `npm run lint` and the `node --test`/`tsx` runners transpile without type-checking.
- **Frontend component tests:** run `npm --prefix frontend run test:component` or `npm --prefix frontend run test:component:coverage`. Use the Node.js version from `.nvmrc`. Both commands fail fast with upgrade guidance on a runtime older than Node.js 24.
- **RAM:** iterate with `npm --prefix backend test -- <file>`; the backend Jest configuration uses the measured six-worker ceiling for the required full `test:coverage` run before opening a PR.
- **Backend PostgreSQL Integration needs a throwaway PostgreSQL server and a throwaway Redis**, so no `verify:*` script runs it. Without `INTEGRATION_DATABASE_URL`, `INTEGRATION_REDIS_URL` and `TEST_DATABASE_URL`, its suites skip. [`docs/TESTING.md`](docs/TESTING.md#backend-postgresql-integration) has the data-loss warning and the commands.
- **No Node ≥ 24 handy?** Type-checking still requires the repository's supported Node/npm toolchain and installed frontend dependencies; use `npm --prefix frontend run typecheck` for the standalone gate.

## Verification Evidence Protocol

- Run the verification command. Read the COMPLETE output. Do not assume success.
- Prefix all evidence claims with `verify:` (e.g., "verify: backend-build exit 0, 0 errors").
- Never use: "should work", "probably fine", "looks correct", "appears to pass".
- Evidence is stale after any subsequent code change. Re-verify after edits.
- If verification fails, fix the issue OR report the failure honestly. Never claim success.
- The CI gates prove the code, not the program. For a change that a listener or an operator can notice, also use the running app. Start it with [`scripts/verify-runtime.sh`](docs/TESTING.md#disposable-full-stack), drive the changed path, and keep the evidence.
- For a bug fix, show the failure on the base commit first.
- End with the list of what you did not verify. Write "none" if it is empty.

## Debugging Protocol

1. **Investigate**: Read full error output. Reproduce the issue. Trace data flow.
2. **Analyze**: Compare to working code. Identify what changed.
3. **Hypothesize**: Form ONE specific root-cause hypothesis.
4. **Implement**: Apply targeted fix. Verify root cause resolved, not symptoms masked.
5. **Escalate**: If 3 consecutive fix attempts fail, stop. Document what was tried and why each failed. Ask the user before continuing.

## Definition of Done

Before reporting completion, confirm ALL:

- Requested change implemented; behavior explained (what, where, why).
- Verification passed for code/config/schema changes (paste evidence with `verify:` prefix).
- Tests added or updated for behavioral changes.
- `CHANGELOG.md` updated for behavior-visible changes.
- No scope expansion beyond original request.
- Documentation updated for new/changed exports, routes, or schemas.
