# Contributing to soundspan

First off, thanks for taking the time to contribute! 🎉

## Getting Started

1. Fork the repository
2. Clone your fork locally
3. Set up the development environment and learn how to reproduce the CI gates locally — see **Local Setup & Pre-PR Verification** in [AGENTS.md](AGENTS.md). (There is no root install; each package builds on its own, and all Node packages require Node ≥ 24.)
4. Generate the database client: `(cd backend && npx prisma generate)`. The setup command does not do this. Without it, the backend typecheck reports hundreds of errors in files that you did not touch.
5. Create a new branch from `main` for your changes

## Git Hooks

The `.githooks` directory is optional, local-only, gitignored, and not tracked.
Create it manually if you want to maintain a local pre-commit hook, then enable
it with:

```bash
mkdir -p .githooks
git config core.hooksPath .githooks
```

Your local hook can run `awm verify` on staged code files before each commit.

## Branch Strategy

All development happens on the `main` branch:

- **All PRs should target `main`**
- Every push to `main` builds the `main` Docker images
- Stable releases are created via version tags

## Versioning Notes

- Current development target: **`Unreleased`**
- Use the [`main` images](docs/DEPLOYMENT.md#main-channel-development) to test unreleased features
- Releases have no fixed schedule. A release ships when its changes are ready and tested. Until then, merged work is listed under `[Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md).
- Keep docs current with behavior changes (update `README.md` and `CHANGELOG.md` in the same PR when applicable)

## What to Expect After You Open an Issue or Pull Request

soundspan has one active maintainer. These are targets, not guarantees:

| You open | First response from a person |
| --- | --- |
| A bug report or feature request | Within 7 days |
| A pull request | Within 14 days |

- A first response is a question, a decision or a review. Automated review comments do not count.
- If the target has passed, add a comment to the issue or pull request. That is welcome, not rude.
- A bug report with a version, steps and logs gets an answer sooner, because nobody has to ask for them.
- On your first pull request, the checks wait until the maintainer approves the workflow run. You do not have to do anything.
- A large pull request takes longer than several small ones. Open an issue first, so that you do not build something that cannot be merged.

## Making Contributions

### Security Problems

Do not open a public issue. [Report the problem privately](https://github.com/soundspan/soundspan/security/advisories/new) on GitHub.

### Bug Fixes

1. Check existing issues to see if the bug has been reported
2. If not, open a bug report issue first
3. Fork, branch, fix, and submit a PR referencing the issue

### Small Enhancements

1. Open a feature request issue to discuss first
2. Keep changes focused and minimal

### Large Features

Please open an issue to discuss before starting work.

## Coding Standards

All contributions must follow the [coding-handbook](https://github.com/BonzTM/coding-handbook): the `typescript/` module for TS/JS and the `python/` module for the `services/**` sidecars. See **Coding Standards & Handbook** in [AGENTS.md](AGENTS.md) for the full policy and precedence — that section is the authority.

## Verify Your Change

Find the rows that match your change. Run the quick checks while you work and the full checks once before you push. [AGENTS.md](AGENTS.md#reproduce-the-ci-gates-locally-run-before-every-pr) asks for the full set of CI checks before every pull request. If you cannot run all of them, run at least the rows that match and say in the pull request what you left out. All commands run from the repository root, after the setup in [Getting Started](#getting-started).

| You changed | Quick checks while you work | Full checks before you push |
| --- | --- | --- |
| Documentation only | `npm run check:docs` | None. CI still runs the code checks |
| Frontend | `npm --prefix frontend run lint`<br>`npm --prefix frontend run typecheck`<br>[one test file](#run-one-test-file) | `npm run verify:frontend` |
| Backend | `npm --prefix backend exec -- tsc --noEmit -p backend`<br>[one test file](#run-one-test-file) | `npm run verify:backend` |
| An API route | The backend checks<br>`npm --prefix backend test -- src/config/__tests__/openapiRouteSync.test.ts`<br>`node scripts/ci/check-routes-readme.mjs`<br>`node scripts/ci/check-route-error-canon.mjs` | The backend checks and the [full-stack validation](#full-stack-validation-requirements) |
| Database schema, raw SQL, locks or transactions | The backend checks | The backend checks and the [PostgreSQL integration suite](docs/TESTING.md#backend-postgresql-integration). Use a throwaway database |
| A Python sidecar in `services/` | The test command of [that sidecar](docs/TESTING.md#python-sidecars) | The same command and the [quality command](docs/TESTING.md#python-sidecars) |
| `services/common/` | `pytest services/common/tests -q` in the [quality environment](docs/TESTING.md#python-sidecars) | The same command, the test commands of all sidecars and the [quality command](docs/TESTING.md#python-sidecars) |
| `packages/media-metadata-contract/` | `npm run verify:contract` | The contract, backend and frontend checks |
| An environment variable | `node scripts/ci/check-env-docs.mjs` | The checks of the code that reads it |
| The Helm chart | `npm run verify:helm` | `npm run verify:helm` |
| A Dockerfile | `node --test scripts/ci/dockerfile-hygiene.test.mjs` | Build the image that you changed. For a backend image, also run [`backend-runtime-files.sh`](docs/TESTING.md#enforced-ratchets) |
| npm dependencies or overrides | `npm run check:override-staleness` | The checks of the package that you changed |

For every change to code, also run `npm run verify:gates` before you push. It covers formatting, file and function size, and most of the checks in [When a check fails](#when-a-check-fails).

`npm run verify` runs the full frontend, backend, Helm and gate checks in one command. It needs Helm and the [Chromium headless shell](docs/TESTING.md#required-chromium-journeys). It does not run the Python, PostgreSQL integration or backend typecheck jobs.

### Run one test file

```bash
npm --prefix backend test -- <file>.test.ts
(cd frontend && node --test --import tsx tests/unit/<file>.test.ts)
(cd frontend && node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/<file>.component.test.ts)
```

[`docs/TEST_MATRIX.md`](docs/TEST_MATRIX.md) lists the test files for each part of soundspan.

### When a check fails

| Failure | What it means | What to do |
| --- | --- | --- |
| Prettier | A file is not formatted | Run `npm run format`. For Python, use `ruff format services` |
| ESLint warning count | The frontend has more warnings than the limit in `frontend/package.json` | Fix the warnings that you added. Do not raise the limit |
| File size | A file is over 1,500 lines and new, or a listed file grew | Move a self-contained part into its own module |
| Function size | A function outside the tests that you added or changed now has more than 60 statements, or one that was already over 60 grew | Split it. See [Changed functions](docs/TESTING.md#changed-functions) |
| Environment variables | A variable is missing from the docs or from a deployment file | Add it to [every place that AGENTS.md lists](AGENTS.md#repository-specific-rules) |
| Route error canonicalization | A route builds its own 500 response or exposes an error message | Use `sendInternalRouteError` or `AppError`. See [`backend/src/routes/README.md`](backend/src/routes/README.md) |
| Routes README | A route module is not in the index | Update [`backend/src/routes/README.md`](backend/src/routes/README.md) |
| Documentation | A link, a heading anchor, a file name or a design status in the documentation is wrong | Correct the name. See [Documentation](docs/TESTING.md#documentation) |
| Source scraping | A test reads source code instead of checking behavior | Test the behavior. See [What to test](docs/TESTING.md#what-to-test) |
| Coverage | Total backend coverage is below the floor | Test the behavior that you added, including the error paths. `npm run verify:backend` prints the totals but does not compare them with the [floors](docs/TESTING.md#coverage-floors) |
| Gitleaks | A commit contains something that looks like a secret | If the secret is real, revoke it first. Then remove it from the commit itself, because a later commit does not remove it from the history |

The function check compares your branch with `origin/main`. In a fork, `origin/main` can be old, and the check then reports code that you did not write. Fetch this repository and name the base yourself:

```bash
git remote add upstream https://github.com/soundspan/soundspan.git
git fetch upstream main
npm run check:function-size -- --base "$(git merge-base upstream/main HEAD)"
```

If a check fails and you cannot see why, push and ask in the pull request. The exception is a possible secret: never push it, not even to ask.

## Testing Frameworks and Structure

Canonical testing guide:

- [`docs/TESTING.md`](docs/TESTING.md)

Summary:

- Backend automated tests: Jest + ts-jest under `backend/src/**/__tests__/`
- Frontend CI-gated tests: unit tests under `frontend/tests/unit/`, component tests under `frontend/tests/component/`, and the standalone typecheck
- [Required Chromium journeys](docs/TESTING.md#required-chromium-journeys) use an isolated production frontend. Full E2E and predeploy runs use the configured server.
- Backend manual diagnostics (not Jest): `backend/scripts/manual-tests/`
- Python sidecars: all four sidecars have `pytest` suites under `services/*/tests/`

Key backend commands:

```bash
npm --prefix backend test
npm --prefix backend run test:coverage
npm --prefix backend run test:smoke
```

Manual backend diagnostics:

```bash
npm --prefix backend run test:manual:artist-normalization
npm --prefix backend run test:manual:download-dedup
```

Key frontend commands:

```bash
npm --prefix frontend run lint
npm --prefix frontend run typecheck
npm --prefix frontend run build
npm --prefix frontend run test:unit
npm --prefix frontend run test:component
(cd frontend && npm exec -- playwright install --only-shell chromium)
npm --prefix frontend run test:journeys
npm --prefix frontend run test:e2e
npm --prefix frontend run test:predeploy
```

## Full-Stack Validation Requirements

For features or fixes involving APIs, auth, routing/proxying, or external client integrations:

1. Validate backend-direct behavior (route works when called against backend base URL).
2. Validate frontend-base-URL behavior for the same flow in split deployments.
3. Confirm docs tell users the correct URL to configure for their deployment mode.
4. For client-compatibility work, run at least one real-client handshake test or client-profile emulation that matches documented user setup.
5. If the change touches Subsonic/OpenSubsonic routing, run `cd backend && npm run test:smoke:subsonic-proxy`.

If behavior differs between AIO and split deployments, call it out explicitly in the PR description and docs.

## CI Quality Workflow

The **Quality Visibility** workflow (`.github/workflows/quality-visibility.yml`) runs on pull requests to `main`, on pushes to `main`, `develop`, and `feature/**`, and on manual dispatch. Its jobs fall into two groups.

Enforcement jobs do not set `continue-on-error`. A failure in any of these jobs always fails the workflow run:

- Backend Tests + Coverage: backend Jest tests, the coverage summary and coverage gate, and the coverage artifact upload
- Backend PostgreSQL Integration
- Backend Typecheck
- Frontend Typecheck
- Python Quality
- Enforcement Gates
- Enforcement Gates Build runs `npm run verify:contract`, the [raw SQL check](docs/TESTING.md#raw-sql), the [federation SQL check](docs/TESTING.md#federation-sql), the [changed-function check](docs/TESTING.md#changed-functions), OpenAPI route synchronization and repository-wide formatting checks

Frontend Quality Visibility always blocks pull requests. It runs lint, a production build, unit tests, component tests and the required Chromium journeys. On pushes and manual runs, it follows the visibility setting.

The following jobs set `continue-on-error` unless `CI_NON_BLOCKING_TEST_VISIBILITY` is `false`.

- Backup Restore Smoke
- Python Sidecar Tests: one job for each of the four sidecars
- Helm Chart Visibility

Branch protection, not this workflow, decides which checks must pass before a merge. `AGENTS.md` lists the local command for each job except Backup Restore Smoke, which `docs/TESTING.md` covers. `docs/TESTING.md` describes what each job checks.

### Backend coverage gate

When the gate is on, the Backend Tests + Coverage job fails if any coverage total is below its floor. These repository variables control the gate:

- `CI_ENFORCE_TEST_GATE`: the gate is on when the variable is unset or `true` (upper or lower case). Any other value turns the gate off, and the job only reports coverage.
- `COVERAGE_LINE_MIN`, `COVERAGE_BRANCH_MIN`, `COVERAGE_FUNCTION_MIN`, `COVERAGE_STATEMENT_MIN`: these override the floors that the workflow sets.

### Backend coverage artifacts

Each run uploads `backend/coverage/` as the `backend-coverage-*` artifact. It contains:

- `lcov.info`
- `coverage-summary.json`
- `jest-results.json`
- generated markdown summary (`coverage-summary.md`)

The workflow summary includes:

- total statement/branch/function/line coverage
- test suite and test counts
- lowest-coverage files
- zero-percent coverage file list
- the coverage gate result when the gate is on

## AWM Repo Contract

[AWM](https://github.com/bonztm/agent-workflow-manager) is an optional tool for people who work with coding agents. You do not need it to contribute, and CI does not run it. If you do not use it, skip this section.

- Repo contract: `AGENTS.md`
- AWM rules: `.awm/awm-rules.yaml`
- AWM tests: `.awm/awm-tests.yaml`
- AWM workflow gates: `.awm/awm-workflows.yaml`
- AWM feature plan schema: `docs/AWM_FEATURE_PLANS.md`

With AWM installed, run before pushing:

```bash
awm sync --project soundspan --mode working_tree --insert-new-candidates --project-root .
awm verify --project soundspan --phase review --file-changed <path>
awm health --project soundspan --include-details
```

For backend or `packages/media-metadata-contract/` changes, `awm verify` remains receipt-scoped and targeted. It does not run the full backend build or coverage. Run `npm --prefix backend run build` and `npm run verify:backend` yourself before you open a pull request.

When the active receipt matches a repo-defined review gate, also start the cross-model review. It reads the changes and runs no build or tests:

```bash
awm review --run --project soundspan --receipt-id <receipt-id>
```

For net-new feature work, use the repo-local AWM feature plan schema from `docs/AWM_FEATURE_PLANS.md`: root plans use `kind=feature`, split execution streams use `kind=feature_stream`, and `awm verify` enforces the required hierarchy and metadata through `scripts/awm-feature-plan-validate.py`.

## Pull Request Process

1. **Target the `main` branch**
2. Keep it to one change. Put unrelated cleanup in its own pull request
3. Add a test that fails without your change if you change behavior. A refactor needs no new test. See [What to test](docs/TESTING.md#what-to-test)
4. Run the checks for [your type of change](#verify-your-change)
5. Update `CHANGELOG.md`, and the guide in `docs/` that covers the feature, when users or operators will notice the change
6. Fill out the PR template completely. List the commands you ran and their results
7. Wait for the required checks and the review. Docker images are not built for pull requests, so a green result does not prove that an image builds

## Questions?

Open a [Discussion](https://github.com/soundspan/soundspan/discussions) for questions that aren't bugs or feature requests.

Thanks for contributing!
