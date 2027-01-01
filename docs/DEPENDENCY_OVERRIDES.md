# npm Dependency Override Lifecycle

npm overrides are temporary transitive-dependency floors. The package manifests
remain the source of truth. This register explains why each surviving override
exists and what must happen before it can be removed.

The dependency chains below come from the
[`backend`](../backend/package-lock.json) and
[`frontend`](../frontend/package-lock.json) lock graphs. The media metadata
contract package currently has no overrides.

## Active overrides

| Package | Override selector | Pinned version | Advisory | Blocking direct dependency chain | Removal condition |
| --- | --- | --- | --- | --- | --- |
| [`backend`](../backend/package.json) | `uuid@>=8.0.0 <11.1.1` | `11.1.1` | [`GHSA-w5hq-g745-h8pq`](https://github.com/advisories/GHSA-w5hq-g745-h8pq) / `CVE-2026-41907` | `bull@4.16.5 -> uuid@^8.3.0` | Remove when Bull's declared `uuid` range resolves to `11.1.1` or newer without the override and the backend production audit remains clean. |
| [`frontend`](../frontend/package.json) | `ws@>=8.0.0 <8.23.4` | `8.23.4` | [`GHSA-37g9-w4hg-h9qr`](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) / `CVE-2026-140009`, [`GHSA-25qv-j4h4-x525`](https://github.com/advisories/GHSA-25qv-j4h4-x525) / `CVE-2026-162251`, [`GHSA-8862-65x6-997w`](https://github.com/advisories/GHSA-8862-65x6-997w) / `CVE-2026-162250` | `socket.io-client -> engine.io-client@6.6.8 -> ws@~8.21.0` | Remove when Engine.IO Client declares a range that resolves to `8.23.4` or newer without the override and the frontend production audit remains clean. |
| [`backend`](../backend/package.json) | `glob@>=9.0.0 <15.0.14` | `15.0.20` | [`GHSA-3g3m-2fjr-6pw4`](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) / `CVE-2026-118773`, [`GHSA-c6wh-w8c3-cv3g`](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) / `CVE-2026-144291`, [`GHSA-qxr8-q827-836c`](https://github.com/advisories/GHSA-qxr8-q827-836c) / `CVE-2026-137196`, [`GHSA-ph72-6qx5-m2gq`](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) / `CVE-2026-162270`, [`GHSA-w4g8-mp59-hhc3`](https://github.com/advisories/GHSA-w4g8-mp59-hhc3) / `CVE-2026-162268` | `swagger-jsdoc@6.3.0 -> glob@11.1.0` (exact pin); dev: `jest-config` / `jest-runtime` / `@jest/reporters -> glob@^13.0.6`, `test-exclude -> glob@^10.4.1` | Remove when `swagger-jsdoc` and the Jest packages declare ranges that resolve to `15.0.14` or newer without the override and the backend audit stays clean. |
| [`backend`](../backend/package.json) | `minimatch@>=7.0.0 <11.0.25` | `11.0.31` | [`GHSA-g3hv-75wg-m249`](https://github.com/advisories/GHSA-g3hv-75wg-m249) / `CVE-2026-118764`, [`GHSA-c859-jr93-m5j4`](https://github.com/advisories/GHSA-c859-jr93-m5j4) / `CVE-2026-140006`, [`GHSA-hqmv-qgp3-jx75`](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) / `CVE-2026-140007`, [`GHSA-p9q2-3w37-w9wr`](https://github.com/advisories/GHSA-p9q2-3w37-w9wr) / `CVE-2026-162207`, [`GHSA-69rp-mmxg-f33g`](https://github.com/advisories/GHSA-69rp-mmxg-f33g) / `CVE-2026-162208`, [`GHSA-x3pc-7mcg-p4r2`](https://github.com/advisories/GHSA-x3pc-7mcg-p4r2) / `CVE-2026-162209` | `archiver -> readdir-glob@3.0.0 -> minimatch@^10.2.2`; dev: `test-exclude -> minimatch@^10.2.2` | Remove when `readdir-glob` and `test-exclude` declare ranges that resolve to `11.0.25` or newer without the override and the backend audit stays clean. |
| [`frontend`](../frontend/package.json) | `minimatch@>=7.0.0 <11.0.25` | `11.0.31` | [`GHSA-g3hv-75wg-m249`](https://github.com/advisories/GHSA-g3hv-75wg-m249) / `CVE-2026-118764`, [`GHSA-c859-jr93-m5j4`](https://github.com/advisories/GHSA-c859-jr93-m5j4) / `CVE-2026-140006`, [`GHSA-hqmv-qgp3-jx75`](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) / `CVE-2026-140007`, [`GHSA-p9q2-3w37-w9wr`](https://github.com/advisories/GHSA-p9q2-3w37-w9wr) / `CVE-2026-162207`, [`GHSA-69rp-mmxg-f33g`](https://github.com/advisories/GHSA-69rp-mmxg-f33g) / `CVE-2026-162208`, [`GHSA-x3pc-7mcg-p4r2`](https://github.com/advisories/GHSA-x3pc-7mcg-p4r2) / `CVE-2026-162209` | dev: `eslint` / `@eslint/config-array` / `@typescript-eslint/typescript-estree -> minimatch@^10.2.x` | Remove when ESLint and typescript-eslint declare ranges that resolve to `11.0.25` or newer without the override and the frontend audit stays clean. |
| [`backend`](../backend/package.json) | `effect@>=3.0.0 <3.22.1` | `3.22.6` | [`GHSA-7589-6fvf-x4pw`](https://github.com/advisories/GHSA-7589-6fvf-x4pw) / `CVE-2026-121707` | `prisma@7.10.1 -> @prisma/config@7.10.1 -> effect@3.20.0` (exact pin) | Remove when `@prisma/config` declares `3.22.1` or newer and the backend production audit remains clean. |
| [`backend`](../backend/package.json) | `mysql2@>=3.0.0 <3.25.0` | `3.27.0` | [`GHSA-f763-mv98-7rv9`](https://github.com/advisories/GHSA-f763-mv98-7rv9) / `CVE-2026-139877` | `prisma@7.10.1 -> mysql2@3.24.4` (exact pin; the application uses PostgreSQL only) | Remove when the Prisma CLI declares `3.25.0` or newer and the backend production audit remains clean. |

## Adding an override

1. Upgrade the direct dependency that owns the transitive chain first.
2. Add an override only when the direct dependency's compatible releases still
   admit a vulnerable transitive version.
3. Use the narrowest affected selector and a fixed safe floor.
4. Add one row above with the advisory, blocking chain, and measurable removal
   condition. Use `Transitive floor; advisory unknown` when audit data does not
   identify an exact advisory.
5. Regenerate only the affected package lockfile.
6. Run the affected package's production audit and targeted compatibility
   checks.

Do not use `npm audit fix --force` to bypass an incompatible direct dependency.

## Monthly shed pass

Run the shed pass with the first dependency-review cycle of each month.

1. Run the override staleness guard.
2. Remove one candidate override in an isolated copy of the package tree.
3. Regenerate the copied lockfile without changing direct dependency versions.
4. Confirm the natural resolution meets the documented safe floor.
5. Run `npm audit --omit=dev` in the copy.
6. Remove the override and its register row only when the audit reports zero
   vulnerabilities.

`scripts/ci/check-override-staleness.mjs` fails when an override's package name
has no resolved entry in the corresponding lock graph. It also emits a
non-fatal warning when the lock contains a newer release on the pinned major
line. That warning identifies a shed candidate; it does not prove how npm will
resolve after the override is removed.
