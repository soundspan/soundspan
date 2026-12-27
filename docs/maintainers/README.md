# Maintainer Docs

This directory holds tracked maintainer-only guidance.

- `LOGGING_STANDARDS.md` documents the current shared logging expectations for frontend, backend, and Python sidecars.
- `RELEASE_NOTES_TEMPLATE.md` is consumed by `scripts/release/generate-notes.mjs`, carries the standing 2.0.0 upgrade path plus per-release `--upgrade-note` bullets, and is guarded by a blocking release-helper test.
- `scripts/release/*.mjs` contains the tracked release-prep, chart-sync, and release-notes helpers. They run outside AWM.

These docs are not part of the AWM control plane. Treat
`LOGGING_STANDARDS.md` as human reference material, not a machine-enforced
contract.
