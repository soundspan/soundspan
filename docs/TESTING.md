# Testing Guide

This document is the canonical testing reference for soundspan.

It defines:

- testing frameworks by component,
- test directory structure and naming conventions,
- CI visibility/gating behavior,
- manual vs automated test boundaries.

## Frameworks by Component

| Component                      | Framework                                                                            | Primary command(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Notes                                                                                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend (`backend/`)           | Jest + ts-jest                                                                       | `npm --prefix backend test`, `npm --prefix backend run test:coverage`                                                                                                                                                                                                                                                                                                                                                                                                                                        | Unit, contract and runtime tests under `backend/src/**/__tests__`; real-PostgreSQL suites under `backend/tests-integration/`                                                                                                                                                                                                                     |
| Frontend (`frontend/`)         | Node test runner (unit + component), Playwright (E2E), ESLint, TypeScript            | `npm --prefix frontend run typecheck`, `npm --prefix frontend run test:unit`, `npm --prefix frontend run test:component`, `npm --prefix frontend run test:component:coverage`, `npm --prefix frontend run test:config:runtime`, `npm --prefix frontend run test:e2e`, `npm --prefix frontend run test:predeploy`, `npm --prefix frontend run lint` | Standalone typecheck covers source and test files; unit specs live under `frontend/tests/unit`; component specs under `frontend/tests/component`; E2E specs under `frontend/tests/e2e`; the runtime-config smoke reloads production Next.js config after dependency pruning in the AIO image |
| Python sidecars (`services/*`) | `pytest`, Ruff, mypy                                                                 | [Isolated test and quality commands](#python-sidecars)                                                                                                                                                                                                                                                                                                                                                                                                | Test suites run through the `Python Sidecar Tests` matrix; blocking static-analysis and format checks run through `Python Quality`. Counts drift; see CI output for the current totals.                                                                                                      |

## Directory Structure (Canonical)

### Backend (automated Jest tests)

The ordinary backend suite uses colocated `__tests__` directories under
`backend/src/`. Real-boundary suites live under `backend/tests-integration/`.

| Path                                                  | Scope                                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------- |
| `backend/src/__tests__/`                              | entrypoint/runtime/contract behavior crossing domains             |
| `backend/src/config/__tests__/`                       | configuration-adjacent contract and OpenAPI synchronization tests |
| `backend/src/metrics/__tests__/`                      | metric registration and labels                                    |
| `backend/src/routes/__tests__/`                       | route compatibility and API contract tests                        |
| `backend/src/scripts/__tests__/`                      | backend maintenance and migration script tests                    |
| `backend/src/services/__tests__/`                     | service-level behavior/regression tests                           |
| `backend/src/services/<domain>/__tests__/`            | tests of one service domain, for example `discovery` or `lidarr`  |
| `backend/src/workers/__tests__/`                      | worker orchestration/scheduler/claim behavior                     |
| `backend/src/workers/processors/__tests__/`           | queue processor behavior tests                                    |
| `backend/src/jobs/__tests__/`                         | background job modules                                            |
| `backend/src/middleware/__tests__/`                   | middleware auth/rate-limit behavior                               |
| `backend/src/utils/__tests__/`                        | utility-level tests                                               |
| `backend/tests-integration/*.integration.test.ts`     | real-PostgreSQL correctness tests                                 |
| `backend/tests-integration/*.scale.integration.test.ts` | release-gated PostgreSQL and Redis volume tests                  |

### Backend (manual/diagnostic scripts, not part of Jest suite)

Manual scripts live under `backend/scripts/manual-tests/`.

| Path                                                  | Purpose                               | Command                                                     |
| ----------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------- |
| `backend/scripts/manual-tests/artistNormalization.ts` | artist normalization diagnostics      | `npm --prefix backend run test:manual:artist-normalization` |
| `backend/scripts/manual-tests/downloadDedup.ts`       | end-to-end download dedup diagnostics | `npm --prefix backend run test:manual:download-dedup`       |

These scripts intentionally run outside Jest because they are operator diagnostics and may require live DB/service state.

### Frontend

| Path                                     | Scope                                                            |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `frontend/tests/unit/*.test.ts`          | lightweight unit/logic tests (Node test runner, loaded through `tsx`) |
| `frontend/tests/component/*.test.ts`     | server-rendered component regressions for targeted UI surfaces   |
| `frontend/tests/e2e/*.spec.ts`           | player layout checks against mocked API responses                |
| `frontend/tests/e2e/predeploy/*.spec.ts` | release-readiness/predeploy flows                                |
| `frontend/tests/e2e/fixtures/`           | Playwright helper fixtures                                       |

## Naming Conventions

### Backend Jest tests

- `*Compat.test.ts`: API/client compatibility contracts.
- `*Contract.test.ts`: explicit protocol/behavior contracts.
- `*Runtime.test.ts`: runtime bootstrap/lifecycle behavior with mocks.
- domain-specific descriptive names for targeted regressions.

### Frontend Playwright tests

- `*.spec.ts` for E2E flows.
- `required/*.journey.ts` for [required Chromium journeys](#required-chromium-journeys).
- `predeploy/` subtree for release-focused validation paths.
- `predeploy/media-contract.spec.ts` validates media contract behavior (`Range` + `206`, CORS headers, content-type correctness; MP4 responses also get fast-start `moov` sanity checks).

### Frontend Node unit tests

- `*.test.ts` under `frontend/tests/unit/`.
- Keep tests focused on deterministic UI/domain logic helpers.

### Frontend component tests

- `*.component.test.ts` under `frontend/tests/component/`.
- Run `npm --prefix frontend run test:component` with the Node.js version from `.nvmrc`; the command fails fast with upgrade guidance on a runtime older than Node.js 24.
- Use Node test runner with module-mock support and the existing `tsx` loader path.

## What to Test

A test exists to catch a wrong behavior. Coverage is a side effect, not a target.

- Add a test for a change to observable behavior: an API response, persisted data, an authorization or security decision, input parsing, concurrency, a migration, or an external integration. Include the negative and error paths.
- A refactor that keeps behavior needs no new test. The existing tests are its proof.
- Give each rule one home. Extend the suite that already proves the rule. Do not repeat the rule through each caller.
- Prove database behavior in the [PostgreSQL integration suite](#backend-postgresql-integration). Constraints, locks, transactions and raw SQL need a real PostgreSQL. Do not keep a mocked copy of an integration test in the unit suites.
- Assert results. A test that can fail only when its own mocks change proves nothing.
- Do not pin file layout, module wiring or exact log wording. A test that a secret is masked in a log line asserts a result and is welcome.
- Do not add a suite to reach uncovered branches. The existing `*BranchCoverage` and `*edgeCases` files are not a pattern to copy.

## Running Tests Locally

### Repository orchestration

`npm run verify` runs the backend, frontend, Helm, and enforcement-gate checks.
Run the [Python sidecar commands](#python-sidecars) in separate environments.
The `verify:ci` and `verify:python` shortcuts use a single Python interpreter.

### Raw SQL

Run `npm run check:raw-sql:test` and `npm run check:raw-sql` after `npm run setup:ci`.
The check parses every production script under `backend/src`.
It compares each use of a `$queryRaw` or `$executeRaw` method name with [`scripts/ci/raw-sql-sites.json`](../scripts/ci/raw-sql-sites.json).
That file lists the approved functions and their call counts under the names of the entries in [`AGENTS.md`](../AGENTS.md#repository-specific-rules).

The check fails on:

- a call that the file does not list
- a listed function that has fewer calls
- an entry name that `AGENTS.md` does not have
- an `Unsafe` call outside the two vector index functions
- the module name `pg` outside backup and restore

It checks where raw SQL is, not what it does. Review the statement, its bound values, `Prisma.raw` fragments and renamed methods yourself.
To add a call, get approval for the `AGENTS.md` entry first. Then list the function and add a test to the [PostgreSQL integration suite](#backend-postgresql-integration).

### Federation SQL

Run `npm run check:federation-sql:test` and `npm run check:federation-sql` after `npm run setup:ci`.
The check parses backend scripts with `federat` in the path, excluding test files.
It requires one direct `$queryRaw` tag in each of the three [approved page writers](../AGENTS.md#repository-specific-rules).
It rejects additional direct raw SQL references, unsafe variants and raw fragments.
It checks syntax and location. Review computed properties, indirect aliases and imported helpers separately.

Use the [PostgreSQL integration suite](#backend-postgresql-integration) to verify the SQL behavior.
The federation catalog test checks full-page insert and replay counts, conflicts, returned identities, cleanup and rollback.

### Changed functions

Run `npm run check:function-size` at the repository root after `npm run setup:ci`.
The local comparison starts at the merge base of `origin/main` and `HEAD`.
It includes committed, staged, unstaged and non-ignored untracked source.
Untracked entries in the root npm cache are excluded. Tracked files there are checked.
Stage renames together so Git can pair the two paths.
To select a specific base, run `npm run check:function-size -- --base <full-commit-SHA>`.
A shallow checkout must contain that base.
Pull requests compare the merge result to the base commit.
Push and manual checks compare the tip to its first parent.

The check uses the backend TypeScript compiler and the Python standard library.
Install `python3` for Python inputs. CI uses Python 3.14.
Source includes tests and tooling.
Test source is measured and reported, but its result stops at `review`.
A path is test source when a directory in it is named `__tests__`, `tests`, `test`, `tests-integration` or `tests-scale`.
A file named `*.test.<ext>`, `*.spec.<ext>`, `test_*.py` or `conftest.py` is also test source.
Every changed implementation gets a qualified name where available, a line number, and separate before and after measurements.

| Result | Review action |
|---|---|
| `ok` | Check one responsibility, inputs, error handling, cleanup and targeted tests. |
| `review` | For 31–60 statements, split distinct decisions or explain why the unit is cohesive. |
| `inspect` | A short statement count spans more than 60 physical lines. Inspect JSX, compound expressions, deeply nested calls and large data literals. |
| `block` | Split units above 60 statements. Existing oversized implementations cannot grow. Production source and tooling only. |
| `exception` | Verify the specific reason and test evidence with the owner. |

The [TypeScript](https://github.com/BonzTM/coding-handbook/blob/main/typescript/foundations/style-and-review.md) and [Python](https://github.com/BonzTM/coding-handbook/blob/main/python/foundations/style-and-review.md) handbooks set the targets.
The estimate counts statements in the innermost implementation.
A nested function declaration counts once in the parent.
Its body has a separate count.
A concise arrow or lambda has a single expression.
TypeScript variable declarations count individually.
Overload signatures, type aliases, interfaces and Python docstrings add no statements.
A long expression can contain several decisions. Review those decisions even with a low count.

The comparison uses the base implementation as the allowance for each unchanged body.
After exact matches, a repeated name on either side of a comparison can make callback identity ambiguous.
The smallest unmatched oversized count limits growth in that group.
Review the actual callbacks in the diff.

Keep exceptions in `scripts/ci/function-reviews.json`.
For a justified oversized unit, record `file`, `name`, the reported SHA-256 `digest`, `owner`, `invariant`, `risk`, test `proof` and a `revisit` trigger in `exceptions`.
The digest includes the signature, decorators and body with LF line endings.
Update the record when the reviewed implementation changes.
Remove it when the implementation is deleted or reduced within the limit.
Generated source needs a `generated` entry with the exact `file`, SHA-256 `digest` of the LF text, `owner`, input `source` and `generator`.
A filename alone grants no exemption.
Reviewers verify provenance and justification.

Run `npm run check:function-size:test` for Git fixtures, comparison and TypeScript parsing.
Run `npm run check:function-size:python` in the [quality environment](#python-sidecars) for Python parsing, formatting, lint and types.
Missing bases, syntax errors, unreadable inputs and incomplete comparisons fail the check.
The scan accepts at most 4,096 source paths, 2 MiB per file and 500,000 syntax nodes per input.
Split larger changes before review.

### Documentation

`npm run check:docs` finds documentation that names something that does not exist. It covers:

- Relative links and heading anchors in every tracked Markdown file.
- Files, tests and pages in [`FEATURE_INDEX.json`](FEATURE_INDEX.json).
- Source files and tests in [`TEST_MATRIX.md`](TEST_MATRIX.md) and the READMEs under `frontend/features/`.
- The `Status:` line of each design document against the table in [`README.md`](README.md#design-documents).

Changelogs, release notes and upgrade guides get only the link check. The check does not open external links, and it does not decide whether a sentence is true.

`BASELINE` in `scripts/ci/check-docs.mjs` accepts a known problem. Each entry needs a reason, and an entry without a matching problem fails the check.

### Media metadata contract

Run `npm run verify:contract` from the repository root after `npm run setup:ci`.
The command compiles the shared package, checks test discovery with temporary fixtures and runs `packages/media-metadata-contract/test/*.test.js` against the compiled output.
Node prints totals for passes, failures, cancellations, skips and pending tests.
The check requires at least two passing cases in `index.test.js` and a complete pass in every additional file.
An empty file, a skipped case or a pending case fails the check.

### Backend

```bash
npm --prefix backend ci
npm --prefix backend test
npm --prefix backend run test:coverage
```

Optional smoke checks:

```bash
npm --prefix backend run test:smoke
npm --prefix backend run test:smoke:mbid-auth
npm --prefix backend run test:smoke:subsonic-proxy
npm --prefix backend run test:analyzer:phase4
```

The Jest suites mock `slsk-client`, so they cannot prove that soundspan still
talks to the live Soulseek network. After an `slsk-client` upgrade, run the
live Soulseek smoke with your own Soulseek account. It tests the credentials
the way the settings `Test Connection` button does, logs in, runs one search,
downloads one small audio file from a peer into a temporary directory, and then
deletes it. CI never runs it. `read -rs` keeps the password out of your shell
history; the script never prints it.

```bash
export SOULSEEK_SMOKE_USERNAME=<user>
read -rs SOULSEEK_SMOKE_PASSWORD && export SOULSEEK_SMOKE_PASSWORD
npm --prefix backend run test:smoke:soulseek
```

Stop any soundspan instance that uses the same Soulseek account first: the
Soulseek server allows one session per account, so the smoke and the instance
end each other's sessions. `SOULSEEK_SMOKE_QUERY` changes the search (default
`aphex twin xtal`), and `SOULSEEK_SMOKE_MAX_BYTES` caps the size of the
downloaded file (default 15 MiB).

### Frontend

```bash
npm --prefix frontend ci
npm --prefix frontend run lint
npm --prefix frontend run typecheck
npm --prefix frontend run build
npm --prefix frontend run test:unit
npm --prefix frontend run test:component
npm --prefix frontend run test:component:coverage
npm --prefix frontend run test:config:runtime
npm --prefix frontend run test:e2e
npm --prefix frontend run test:predeploy
```

Notes:

- `test:component:coverage` prints a coverage report for the layout and playback-history components. It enforces no threshold.
- `typecheck` disables incremental state so local verification matches a clean CI checkout and includes standalone `tests/**` files.
- `lint` enforces the ESLint warning budget with `--max-warnings=164`.
- `lint:hex` blocks increases above the 130-use baseline for arbitrary hardcoded
  hex utilities; use the centralized Tailwind theme tokens for new colors.

### Python sidecars

Use separate environments for analyzer tests and static checks. The analyzer
CI job uses Python 3.14, like its image. The quality job uses Python 3.14 with
the streamer dependencies and the DCLAP test manifest. Ruff and mypy target Python 3.11 semantics.
The following commands use isolated environments through `uv`.

```bash
uv run --no-project -p 3.14 --with-requirements services/audio-analyzer/requirements-test.txt -- pytest -q services/audio-analyzer/tests
uv run --no-project -p 3.12 --with-requirements services/vibe-provider-dclap/requirements-test.txt -- pytest -q services/vibe-provider-dclap/tests
uv run --no-project -p 3.15 --with-requirements services/tidal-streamer/requirements-test.txt -- pytest -q services/tidal-streamer/tests
uv run --no-project -p 3.15 --with-requirements services/ytmusic-streamer/requirements-test.txt -- pytest -q services/ytmusic-streamer/tests
uv run --no-project -p 3.14 \
  --with-requirements services/requirements-quality.txt \
  --with-requirements services/vibe-provider-dclap/requirements-test.txt \
  --with-requirements services/tidal-streamer/requirements-test.txt \
  --with-requirements services/ytmusic-streamer/requirements-test.txt \
  -- sh -c 'pytest tests/ -q && pytest services/common/tests -q && npm run verify:python-quality'
```

The [sidecar matrix](../.github/workflows/quality-visibility.yml) defines the
test interpreters. The quality environment also runs AIO image hardening and the shared helper tests.
The shared quality command runs both the per-service
type checks and the broader service-tree check with its module exclusions.

### Backend PostgreSQL integration

The `Backend PostgreSQL Integration` CI job runs the real-PostgreSQL suites in
`backend/tests-integration/` and the analyzer queue-claim test
`services/audio-analyzer/tests/test_queue_claim_postgres_integration.py`. The
same job runs the real-Redis suites, named `*Redis.integration.test.ts`. They
execute the scheduler-claim, enrichment-commit and Listen Together Lua scripts
on a real Redis. The Listen Together suite also checks that the in-memory Redis
model used by the unit suites returns the same replies. No
`verify:*` script runs these suites against real services: without
`INTEGRATION_DATABASE_URL`, the PostgreSQL suites skip, without
`INTEGRATION_REDIS_URL`, the Redis suites skip, and without
`TEST_DATABASE_URL`, the analyzer test skips.

> **Warning:** Use throwaway local infrastructure only. The backend suites
> create and force-drop uniquely named databases on the server named by
> `INTEGRATION_DATABASE_URL`. The analyzer test creates and drops a schema in
> the `TEST_DATABASE_URL` database. The Redis suites write and delete keys
> under unique `test:` prefixes in the logical database named by
> `INTEGRATION_REDIS_URL`, and they refuse a URL without a nonzero `/db-index`
> suffix. Every integration suite also receives this URL as `REDIS_URL`. Never
> point any of these URLs at shared or production services.

Start the local PostgreSQL and Redis on their +1 ports from
`docker-compose.local.yml`, then run the same steps as the CI job:

```bash
docker compose -f docker-compose.local.yml up -d postgres-local redis-local
export INTEGRATION_DATABASE_URL=postgresql://soundspan:soundspan@127.0.0.1:5433/soundspan
export INTEGRATION_REDIS_URL=redis://127.0.0.1:6380/13
export TEST_DATABASE_URL="$INTEGRATION_DATABASE_URL"
pytest services/audio-analyzer/tests/test_queue_claim_postgres_integration.py -q
npm --prefix backend run pretest:integration
npm --prefix backend exec -- tsc --noEmit -p backend/tsconfig.integration.json
npm --prefix backend run test:integration
```

### Scale smoke tier

The scale smoke tier exercises real boundaries at production-like volume. It
runs real PostgreSQL through the repository's migrations, real Redis against a
dedicated logical database, and real ffmpeg-generated 45-minute audio. It is a
pre-release tier, not a per-merge tier. `.github/workflows/scale-smoke.yml` runs
on `chore/release-**` staging-branch pushes and by manual dispatch; it is not
part of `quality-visibility.yml`, `npm run verify`, or `npm run verify:ci`.

This tier exists because every production incident reviewed from 2.0.0 through
HEAD crossed a scale boundary that the ordinary suites did not simulate:

- the index-probe lifecycle entered a deadlock loop;
- a Redis keyspace scan failed around 14,000 keys;
- DCLAP exhausted memory on a 73-minute track.

The backend lane seeds 1,000 artists, 8,000 albums, 100,000 active tracks,
20,000 soft-removed tracks, 50,000 embeddings in one space, and 25,000 Redis
status/reservation keys. It checks keyset backfills, bounded removed-track
purging, Library Health list/count behavior, vibe and loudness coverage,
personal station refills with a 2-second p95 ceiling,
registry-based worker status, the shared rate-limit store, and full-queue
admission. It also computes listening statistics for one listener with 500,000 plays of
40,000 tracks. Database query-shape ceilings are 5-10 seconds. Redis operation
ceilings are 2 seconds. These broad ceilings catch pathological plans and
keyspace scans; they are not micro-benchmarks. The analyzer has a five-minute
measurement deadline. DCLAP has a ten-minute processing deadline and a 2 GiB
peak-RSS ceiling chosen to catch a return to whole-file processing.

Start the local real dependencies, then run the backend lane against the +1
ports from `docker-compose.local.yml`:

```bash
docker compose -f docker-compose.local.yml up -d postgres-local redis-local
INTEGRATION_DATABASE_URL=postgresql://soundspan:soundspan@127.0.0.1:5433/soundspan \
INTEGRATION_REDIS_URL=redis://127.0.0.1:6380/13 \
DATABASE_POOL_SIZE=4 \
npm --prefix backend run test:scale
```

Install ffmpeg plus the two service test manifests and the DCLAP scale test's
only extra runtime dependency, `librosa`, before running the long-audio lane:

```bash
pip install \
  -r services/audio-analyzer/requirements-test.txt \
  -r services/vibe-provider-dclap/requirements-test.txt \
  "librosa>=0.11.0,<1.0"
SCALE_TESTS=1 npm run verify:scale:python
```

`npm run verify:scale` chains both lanes. Without the integration URLs, backend
suites self-skip. Without `SCALE_TESTS=1`, long-audio suites self-skip. Each
long-audio test also self-skips when ffmpeg is unavailable.

> **Warning:** Use throwaway local infrastructure only. The PostgreSQL suite
> creates and force-drops a uniquely named database on the server named by
> `INTEGRATION_DATABASE_URL`. The Redis suite flushes the logical database
> selected by `INTEGRATION_REDIS_URL` before and after the run. It refuses URLs
> without an explicit `/db-index` suffix and refuses database 0 unless
> `ALLOW_SCALE_TEST_REDIS_DB_ZERO=1` is set deliberately. The release workflow
> uses database 13. Never point either URL at shared or production services.

### Required Chromium journeys

Install dependencies with `npm run setup:ci`. From the repository root, install the matching Playwright Chromium headless shell once per browser revision.

```bash
(cd frontend && npm exec -- playwright install --only-shell chromium)
```

Linux CI adds `--with-deps` to install operating system packages. Run the same suite locally with one command.

```bash
npm --prefix frontend run test:journeys
```

The command builds the production frontend. CI and `npm run verify:frontend` reuse the build with `npm --prefix frontend run test:journeys:built`. Leave port 41820 free. Playwright starts a private Next server on `127.0.0.1` and shuts down its process group on exit. Startup has 45 seconds. Each test has 30 seconds. The browser run has four minutes. The CI step has six minutes within a 30-minute job.

The suite exercises the real frontend, browser storage, layout and native audio clock. Playwright supplies the API responses, test accounts, an in-memory WAV recording and simulated provider errors. No backend, live provider or personal library participates. The [predeploy suite](#frontend-e2e-on-host-run-1-ports-recommended) remains separate.

- Session checks rejected credentials, reload, local removal of both tokens and protected navigation. The fixture keeps issued bearer tokens valid after logout to match the server.
- Playback checks the active source and native time before and after pause, seek, resume and Next. Space during a delayed track load must prevent playback until the listener chooses Play. At 320 pixels, Enter and Space must activate only the focused button. Closing a player panel returns focus to its button.
- Queue checks the saved order and index, the previous recording and the current position across reload. It rejects a previous listener's queue and any attempt to save it under the next account.
- Continue on another device pauses a repeated track in one browser context and continues it in a second one. A queue that was never played is not offered. It checks the shown track, the order, the selected occurrence and the native start position. The first device's saved state must stay unchanged.
- Provider failure checks an unavailable YouTube Music stream, visible error feedback, bounded requests and native playback progress on the next recording.
- M3U import checks order in the preview and both submissions, error feedback and a successful retry.
- Podcast access checks keyboard focus and preview navigation, pinch zoom on a 320-pixel viewport and focus recovery after a failed page request.
- Saved music covers seven cases with service workers allowed. It saves an album, closes the page and stops the server. A fresh page must advance native media time after a seek and after Next with no stream request. The browser context records the requests, so an attempt without a server counts too. Further cases check one delivery per play after two reconnects, sign-out, an evicted file, an interrupted save, a full device and an unsupported browser. The suite puts its own fixture server in front of the Next server on a free loopback port, and closes its socket to go offline.
- Content policy checks that covers from podcast, artist and YouTube hosts load through the server, that a Deezer preview plays, and that the browser blocks nothing.
- Desktop window buttons cover ten cases. The fixture puts the geometry of the window buttons into the stylesheets, because headless Chromium has none. With buttons on the left and on the right, only the free space beside them may move the window, and no control may start there. The cases cover the top bar, other text sizes, the skip link, a toast, side panels, a dialog, stream details, the Vibe map, the full-screen player and the login page. A browser tab must keep its layout. Real dragging needs an installed app.
- Player layout covers 23 cases, including near misses beside the desktop buttons, keyboard access to volume and group members, touch volume on wide screens, stream details at 320 pixels, activation during hover, focus return and dismissal without minimizing the player or starting playback.

The reporter matches all 53 cases by suite-relative path and title. Keep the expected cases in `frontend/tests/e2e/required/assessment.ts` in sync with intentional changes to the suite. A missing or extra case, a skip, a retry or an interrupted run fails the gate. The workflow publishes fixed labels, counts, durations and run status. It retains the summary artifact for one day. It uploads no traces, videos, screenshots, request bodies or raw test output.

The Next server enforces the [content security policy](CONFIGURATION_AND_SECURITY.md#browser-content-security-policy) in every case. The configuration runs `next start`, not the custom production server `frontend/server.js`. The journeys therefore do not prove the streaming proxy, HTTPS, a real backend or installed apps.

For a local failure, read `frontend/test-results/required/summary.md`. To diagnose one journey against the existing build, use the list reporter locally. Filtering or replacing the reporter bypasses the complete-suite check. Run the full command again before pushing.

```bash
(cd frontend && npm exec -- playwright test --config=playwright.required.config.ts --reporter=list playback.journey.ts)
```

### Frontend E2E on host-run +1 ports (recommended)

When a live/dev stack may already be using canonical ports (`3030`/`3006`), run local validation on `3031`/`3007`.
This section is for host-run source workflows (`npm run dev`), not pre-published production frontend images.

```bash
docker compose -f docker-compose.local.yml up -d postgres-local redis-local
PORT=3007 npm --prefix backend run dev
PORT=3031 BACKEND_URL=http://127.0.0.1:3007 NEXT_PUBLIC_API_URL=http://127.0.0.1:3007 NEXT_PUBLIC_API_PATH_MODE=direct npm --prefix frontend run dev
```

Run Playwright against the explicit +1 frontend URL:

```bash
SOUNDSPAN_UI_BASE_URL=http://127.0.0.1:3031 npm --prefix frontend run test:predeploy
```

Low-memory guidance:

- Prefer targeted impacted specs first.
- Use `--workers=1` for local stability.
- Run full predeploy/full E2E only when requested or when system headroom is sufficient.

## CI Visibility and Coverage

Quality visibility workflow:

- `.github/workflows/quality-visibility.yml`

| CI job                                 | Blocking     | Checks                                                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend Tests + Coverage               | **Yes**      | Backend Jest tests plus coverage summary and artifacts. The summary step fails the job below the `COVERAGE_*_MIN` floors when `CI_ENFORCE_TEST_GATE` is unset or `true` (upper or lower case). Any other value turns the gate off.                                                                                                                                                    |
| Backend PostgreSQL Integration         | **Yes**      | The analyzer queue-claim PostgreSQL test, a typecheck of `backend/tests-integration/`, and the backend real-PostgreSQL and real-Redis Jest suites, against pgvector and Redis service containers. See [Backend PostgreSQL integration](#backend-postgresql-integration).                                                                  |
| Backup Restore Smoke                   | Configurable | Builds the backend and runs `npm --prefix backend run smoke:backup-restore` against PostgreSQL and Redis service containers. |
| Frontend Quality Visibility            | **PRs** | ESLint with the enforced 164-warning ceiling, Next build, unit tests, component tests and [required Chromium journeys](#required-chromium-journeys). Pushes and manual runs follow the configurable setting. |
| Python Sidecar Tests (matrix)          | Configurable | The four sidecar `pytest` suites. The shared helper suite and the root AIO image-hardening suite run in Python Quality. Local `npm run verify:python` includes both.                                                                                                                                                                    |
| Backend Typecheck / Frontend Typecheck | **Yes**      | Standalone TypeScript checks.                                                                                                                                                                                                                                                                                         |
| Helm Chart Visibility                  | Configurable | Helm lint and render assertions.                                                                                                                                                                                                                                                                                      |
| Python Quality                         | **Yes**      | Root AIO image-hardening tests, the shared sidecar helper tests (`services/common/tests`), `ruff check`, `ruff format --check`, the aggregate `mypy` run, and four per-sidecar `mypy` runs that avoid top-level module collisions.                                                                                                                                               |
| Enforcement Gates                      | **Yes**      | Route-error canonicalization, the source-file-size ratchet, the environment-variable documentation and deployment parity ratchet, the source-scrape ratchet, the routes README index check, the [documentation check](#documentation), and npm override staleness, each with its self-test; the infrastructure and release helper tests (`npm run check:infra-release:test`); Dockerfile hygiene; and the 130-use hardcoded-hex baseline. The companion Enforcement Gates Build job runs the [media metadata contract](#media-metadata-contract), [raw SQL](#raw-sql), [federation SQL](#federation-sql), [changed-function checks](#changed-functions), OpenAPI route synchronization and repository-wide Prettier checks. Local `npm run verify:gates` runs the checks from both jobs. |

Configurable jobs set `continue-on-error` unless the repository variable
`CI_NON_BLOCKING_TEST_VISIBILITY` is `false`. With the variable unset or set to
any other value, their failures do not fail the workflow. The jobs marked
**Yes** and `Enforcement Gates Build` do not use `continue-on-error`; their
failures always fail the workflow.

Branch protection on `main` decides which checks must pass before a merge. Its
required list must include every **Yes** and **PRs** row.

### Coverage floors

The `COVERAGE_*_MIN` repository variables are a backstop against a large
untested change. They are not a target.

- Do not raise a floor to match the measured number.
- The measured number counts the unit lane only. The PostgreSQL integration
  lane collects no coverage.
- When a mocked unit test repeats an integration test, remove the mocked test.
  If the measured number then falls under a floor, ask the owner to lower the
  floor. Do not add a test to hold the number.

### Enforced ratchets

- Frontend ESLint runs with `--max-warnings=164`; any warning count above that
  budget fails lint.
- `npm --prefix frontend run lint:hex` blocks increases above the baseline of
  130 arbitrary hardcoded-hex Tailwind utilities.
- `node scripts/ci/check-route-error-canon.mjs` enforces per-route-file
  baselines for ad-hoc `res.status(500).json(...)` responses. New route files
  have a zero baseline; lower a file's baseline when canonicalizing it.
- `openapiRouteSync.test.ts` keeps documented OpenAPI paths under their mounted
  namespaces, rejects known phantom unprefixed paths, and checks that the API
  version matches the backend package version.
- `scripts/ci/backend-runtime-files.sh IMAGE BACKEND_DIRECTORY` checks that a
  built image has a complete API description and the vibe vocabulary. Image
  Builds runs it on the backend, worker and All-in-One images before it adds
  their tags. Use `/app` for the split images and `/app/backend` for the
  All-in-One image.
- `npm run format:check` applies Prettier checks to the contract, backend,
  frontend, root scripts, and root JSON. `ruff format --check services/` is the
  corresponding blocking Python format check.
- `ruff check services/`, the aggregate mypy invocation, and four per-sidecar
  mypy invocations enforce the configured
  Python lint and typing baseline.

Known follow-ups are deliberately not gated here: an ES2020 `target` in
`frontend/tsconfig.json` and enforced coverage for the frontend API boundary.

Backend coverage artifacts include:

- `backend/coverage/lcov.info`
- `backend/coverage/coverage-summary.json`
- `backend/coverage/jest-results.json`
- generated markdown summary (`backend/coverage/coverage-summary.md`)

AWM repo-contract checks:

- `AGENTS.md`
- `.awm/awm-rules.yaml`
- `.awm/awm-tests.yaml`
- `.awm/awm-workflows.yaml`
- `scripts/awm-cross-review.sh`
- `scripts/awm-feature-plan-validate.py`

Promoted AWM verify quality gates:

- `bash scripts/awm-cross-review.sh --help` (when the AWM review gate surface changes)
- `python3 scripts/test_awm_cross_review.py` (when the AWM review gate flag semantics change)
- `bash scripts/awm-backend-targeted-verify.sh --help` (when the targeted backend verify surface changes)
- `npm --prefix frontend run lint`
- `npm --prefix frontend run build`
- `npm --prefix frontend run test:unit`
- `./scripts/helm-chart-render-check.sh`
- `scripts/docs/*.sh` (when the architecture, the database schema, a feature, a route or a service changes)
- `python3 scripts/awm-feature-plan-validate.py` (when product code changes)

Recommended local AWM validation:

```bash
awm verify --project soundspan --phase review --file-changed <path>
awm health --project soundspan --include-details
```

Backend note:

- `awm verify` keeps backend validation receipt-scoped and targeted via `scripts/awm-backend-targeted-verify.sh`.
- AWM does not run the full backend `build` or `test:coverage`. Run `npm --prefix backend run build` and `npm run verify:backend` yourself before you open a pull request. `awm review --run` only starts a read-only cross-model review.
- The runnable review gate stays provider-aware through `.awm/awm-workflows.yaml` `run.argv`, and `scripts/awm-cross-review.sh --yolo` is the shared high-trust shortcut: Codex gets native `--yolo`, while Claude maps it to `--dangerously-skip-permissions`.
- `scripts/awm-cross-review.sh` gives the reviewer the list of changed files, a diff summary and the scope counts. The reviewer opens the files and runs read-only diff commands itself.

When the active receipt matches a repo-defined review gate in `.awm/awm-workflows.yaml`, run this before `awm done`:

```bash
awm review --run --project soundspan --receipt-id <receipt-id>
```

When the active plan is a repo-local feature plan, keep the plan itself in the AWM `kind=feature` / `kind=feature_stream` schema described in `docs/AWM_FEATURE_PLANS.md`, then run `awm verify` with the active receipt and changed files so the validator is selected:

```bash
awm verify --project soundspan --receipt-id <receipt-id> --phase review --file-changed backend/src/routes/social.ts
```

That verify check executes `scripts/awm-feature-plan-validate.py` with the active receipt and plan context before completion.

Examples:

```bash
awm verify --project soundspan --phase review --file-changed backend/src/routes/social.ts
awm verify --project soundspan --phase review --file-changed frontend/app/page.tsx
awm verify --project soundspan --phase review --file-changed charts/soundspan/Chart.yaml
```

Release helpers remain maintainer-invoked workflows outside `awm verify`; use `scripts/release/*.mjs` when you are preparing an actual release rather than validating ordinary code changes.

## Sidecar Test Standard

Python sidecar `pytest` suites exist for all four sidecars:

- `services/audio-analyzer/tests/`
- `services/vibe-provider-dclap/tests/`
- `services/tidal-streamer/tests/`
- `services/ytmusic-streamer/tests/`

Tests for the helpers that sidecars share live in `services/common/tests/`.
The `Python Quality` job runs them.

Release-gated long-audio suites live separately under:

- `services/audio-analyzer/tests-scale/`
- `services/vibe-provider-dclap/tests-scale/`

The ordinary `verify:python` command points only at `tests/` and does not
collect `tests-scale/`.

Counts drift; see CI output for current totals.

All four sidecars have a `requirements-test.txt` manifest and run in CI through
the `Python Sidecar Tests` matrix job. Run each sidecar suite in a separate
`pytest` invocation because test module basenames collide across sidecars.

Use this structure consistently when adding sidecar tests:

- `services/<service-name>/tests/`
- files named `test_*.py`
- `pytest` as the default framework
- deterministic tests with external calls mocked/stubbed

This keeps sidecars aligned with framework-native best practice and discoverable test layout.
