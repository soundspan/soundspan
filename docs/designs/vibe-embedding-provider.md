# Pluggable Vibe Embedding Provider

Spec drafted 2026-08-16 for [issue #537](https://github.com/soundspan/soundspan/issues/537). Status: shipped (partial: rollout phases 1 to 3 are live; the MuQ-MuLan and hosted providers of phase 4 remain design phase). The registry, blue/green lifecycle, provider HTTP client, and backend-owned audio job path are live. DCLAP is the default provider in split Compose and AIO, and is an opt-in replacement in individual Helm mode. No torch provider path exists. Upstream DCLAP validation measured approximately 0.88 student-to-teacher fidelity. The Gate 2 run (see gate2-report-2026-08-17.md) confirmed the distinct `clap-music-audioset-dclap-student` space and selected the full re-embed migration path. Decision record: keep the LAION-CLAP `music_audioset` 512-dimension space active until cutover; adopt DCLAP's distilled ONNX student as the default provider through a full re-embed; formalize provider and embedding-space abstractions so future model changes are operational rollouts, not schema migrations.

Related: cross-peer taste vectors in Blends ([issue #529](https://github.com/soundspan/soundspan/issues/529)) and federated discovery ([issue #530](https://github.com/soundspan/soundspan/issues/530)) depend on the space-identity contract defined here.

## Problem

Vibe similarity is hard-wired to one implementation: the `services/audio-analyzer-clap` sidecar loads the pip `laion-clap` package (torch, transformers, librosa) with the `music_audioset_epoch_15_esc_90.14.pt` checkpoint and writes 512-dimension vectors to pgvector. Three pressures:

1. **Runtime weight.** The torch stack produces a multi-gigabyte container and slow CPU inference. The deployment base is NAS boxes, Raspberry Pi-class machines, k8s on aging hardware — CPU-first, memory-constrained. Analysis throughput on that fleet is the binding constraint on library onboarding.
2. **Packaging staleness.** The pip `laion-clap` package is dormant (though CLAP-the-architecture is maintained in HF Transformers, and 2026 landscape research found no model that justifies leaving this embedding space — see the research record on issue #537).
3. **Model lock-in.** Vectors are meaningless outside their model's space. Today a model change means a drop-and-recreate migration (the `20260128100000_reduce_embedding_dimension` migration is the precedent) and silent invalidation of every stored embedding. Nothing prevents queries from mixing incompatible vectors beyond convention.

## Decision summary

| Question | Decision |
| --- | --- |
| Embedding space | Keep LAION-CLAP `music_audioset`, 512-dim, cosine; DCLAP advertises a distinct student identity |
| Default provider | DCLAP distilled student, ONNX Runtime, CPU-first; default in Compose/AIO and opt-in in individual Helm mode |
| Former compat/GPU provider | Torch `laion-clap` sidecar removed in 2.3.0 |
| Future providers | MuQ-MuLan (GPU, new space, NC-weights caveat); hosted tags-level adapters only — never embedding-level primaries |
| Space changes | Versioned space registry with background re-embed and threshold cutover |

## Provider interface

A provider is a sidecar (or external endpoint) implementing three operations behind one HTTP contract, plus identity metadata:

```
POST /v1/embed/audio    { trackRef | upload }  -> { vector: float[dim] }
POST /v1/embed/text     { text }               -> { vector: float[dim] }
GET  /v1/space                                  -> { family, checkpointHash,
                                                    dim, sampleRateHz,
                                                    preprocessing, revision,
                                                    textTower }
```

Rules:

- **Text and audio towers travel together.** A provider must serve both from the same joint space, or declare itself audio-only (in which case text→music search is disabled for that space — surfaced in settings, not silently degraded). DCLAP serves both text and audio.
- The backend addresses providers by configured base URL (`VIBE_PROVIDER_URL`), following the existing sidecar patterns: internal-network only, bounded timeouts, health endpoint, the analyzer queue's admission and retry semantics unchanged.
- Vector normalization (L2) and dimension are asserted at the trust boundary on every response; worker writes are also dimension-checked against their resolved target registry row, and a mismatch is a hard job failure rather than a stored vector.

## Embedding-space registry

The half-built hook becomes a real contract. The existing `model_version VARCHAR(50)` column (default `'laion-clap-music'`) is superseded by a registry table:

```
EmbeddingSpace {
  id            cuid
  family        text      // "clap-music-audioset"
  checkpointHash text     // content hash of weights
  dim           int
  preprocessing json      // sample rate, mel config, mono/stereo policy
  status        enum      // active | migrating | retired
  hadVectors    boolean   // durable once the space receives its first vector
  createdAt     timestamp
}
TrackEmbedding.spaceId -> EmbeddingSpace.id   // replaces model_version
```

Invariants:

- **Exactly one `active` space** serves all similarity queries, radio, mixes, Discover Weekly, and text search. Outside the bounded cutover cache window documented below, queries never cross spaces.
- A registered tuple includes canonicalized preprocessing. Reusing `(family, checkpointHash, dim)` with different preprocessing is a provider-configuration error and never mixes vectors or creates a duplicate tuple.
- Vector queries always filter by their resolved space. The legacy global ANN index is removed. Each space with at least 1,000 vectors may have its own partial IVFFlat index; smaller spaces have no ANN index and use an exact scan. The lifecycle creates a missing valid index for the active space after it crosses the floor and drops a retired space's partial index after cleanup.
- In steady state, text queries encode through the active space's text tower. During migration, the backend uses the provider's registered migrating space and the bounded query behavior documented below.
- Cross-peer vector exchange (Blends, federated discovery) transmits `(spaceId identity tuple, vector)`; peers compare identity tuples and only consume vectors whose space matches their own active space. Mismatch downgrades cross-peer features to metadata-level gracefully.

The 1,000-vector threshold is a conservative safety floor, not a claim about the best list count. It supplies at least 25 training vectors per list, prevents empty or tiny-space training, and bounds exact scans to at most 999 vectors. The number of lists follows the size of the space: 40 lists below 2,500 vectors, 100 below 5,000, 200 below 10,000, and 224 above.

### Space migration (blue/green for vectors)

1. Set `VIBE_PROVIDER_URL` on the worker to the new provider and restart it. The worker reads `/v1/space`; an unknown `(family, checkpointHash)` tuple is registered automatically as `migrating`.
2. The enrichment producer queues eligible local tracks missing that target-space vector. The same queue remains bounded and resumable, and the coverage gauge reads the worker target space.
3. When coverage reaches `VIBE_SPACE_CUTOVER_THRESHOLD` (default 95%), the worker first checks the failed tracks. If their share is larger than the rest of the threshold (5% by default), it holds the cutover and logs a warning, unless `VIBE_SPACE_CUTOVER_ALLOW_FAILED=true`. Otherwise the worker builds the target's partial ANN index only if it has at least 1,000 vectors, atomically marks the old space `retired` and the target `active`, then invalidates the active-space cache. A smaller target remains on exact scans until a later lifecycle tick observes that it crossed the floor and builds the index concurrently.
4. The old vectors remain available for `VIBE_SPACE_RETIREMENT_GRACE_DAYS` (default 7). The worker then deletes them in bounded batches, drops their partial index if present, clears the grace anchor to mark cleanup complete, and retains the registry identity row as history.

When the active space contains zero vectors and its durable `hadVectors` marker is false, the worker cuts over immediately without waiting for migration coverage. It does not train an IVFFlat index on an empty or undersized target. The embedding store sets the marker on the first vector, the migration backfills it for existing populated spaces, and the active-space lifecycle builds the target's partial index after backfill reaches 1,000 vectors. A later wipe therefore cannot masquerade as a fresh install. A genuinely fresh install may never deploy the teacher worker, so the guarded shortcut still closes the provider-only text-search dead window without permanently degrading ANN recall.

While the configured provider serves a registered migrating space, text search embeds and queries in that provider space, returning partial results that grow with the backfill; without a qualifying space-specific partial index, its exact scan has a fixed candidate bound and a transaction-local statement timeout. The 60-second provider-space cache continues routing to the same space across cutover and then refreshes its active status.

Vocabulary artifacts declare every `(family, checkpointHash)` identity whose text tower produced compatible vectors. Search blends the cached vocabulary only when one declared identity matches the resolved search space. Missing or mismatched identity metadata skips blending, increments a bounded-reason metric, and emits a rate-limited warning. The checked-in artifact was generated by the teacher text tower and declares both the teacher and DCLAP student identities because DCLAP packages that same text tower; the Gate 2 run recorded identical text-query rankings while keeping the distilled audio tower in a distinct space.

Migration exposes two intentional operational lenses. The vibe embedding coverage gauge and lifecycle logs measure embedded, pending, and failed counts for the migrating worker target so operators can assess cutover readiness and see the permanently failed tail excluded from the actionable denominator. Cutover completion logs retain that failed count. Enrichment progress and feature detection continue to measure the active space because they describe the vectors currently serving user queries.

Tracks added while a migration is running receive only the migrating-space vector. They become available to active-space similarity features at cutover; the worker does not also write the old active space during the migration.

The producer and claim gate continuously admit `null` or `completed` tracks that lack a vector in the worker's target space, plus `pending` rebuild tracks whether or not an older target vector exists. Transient provider timeouts, connection failures, and 5xx responses return to `pending` under a three-attempt bound; content and contract failures remain terminal. This automatically heals migration and post-cutover tails. `POST /api/analysis/vibe/start` remains available as a break-glass way to enqueue missing active-space vectors immediately. Its force mode preserves serving vectors, resets track state, and uses the same bounded per-track reservation admission as the automatic producer.

To abandon the migration before cutover, unset `VIBE_PROVIDER_URL` on the backend and workers, then restart them. Provider registration, backfill, and lifecycle checks stop; the prior active space continues serving, and partial migrating-space vectors remain unused. There is no administration endpoint for deleting that partial state or reversing a completed cutover. After cutover, release rollback requires the pre-upgrade database restore documented in `docs/UPGRADING.md`.

## Default provider: DCLAP student (ONNX)

7M-parameter distilled audio tower + the original CLAP text tower, both ONNX, no torch. Expected effects: container shrinks from multi-GB to ONNX-runtime scale; 5-6x CPU inference speedup (upstream benchmark: Raspberry Pi 5); analysis throughput stops being the onboarding bottleneck on the majority fleet.

### Gate 1 — license and distribution posture

DCLAP is AGPL-3.0; soundspan is GPL-3.0. As a separately-distributed networked sidecar this composes cleanly. The design requires an explicit distribution mode decision, one of:

| Mode | Compliance posture | Operator experience |
| --- | --- | --- |
| (a) Reference upstream's published image | Cleanest — we distribute nothing of theirs | Extra registry dependency; version pinning by digest |
| (b) Build our own sidecar image vendoring their ONNX weights | AGPL obligations attach to that image (source offer for the sidecar) — GPLv3 app unaffected | One registry, our build pipeline, our scanning |
| (c) Fetch weights on first start | No redistribution | Startup network dependency — conflicts with the offline-friendly self-hosting posture |

Recommendation: **(b)**, with the sidecar's repository/source offer documented, matching how the image pipeline already builds and scans sidecars. Alternative accepted outcome: in-house ONNX export of the exact teacher checkpoint (Apache-2.0 checkpoint, zero third-party code) if DCLAP vendoring proves awkward — same runtime win, slightly less speed, zero recall question.

**Executed 2026-08-16:** mode **(b)**. `services/vibe-provider-dclap` builds a project-owned image that vendors the three DCLAP v1 ONNX artifacts with pinned SHA-256 checks and vendors the teacher tokenizer from an immutable Hugging Face commit. The image includes the upstream AGPL-3.0 license and a notice linking both this sidecar's corresponding source and the upstream DCLAP source. The service remains an isolated HTTP-only process and is also embedded in the AIO image as its default vibe provider.

### Gate 2 — mixed-space recall validation

Distillation approximates the teacher. Existing libraries hold teacher vectors, so a student could claim the teacher space only after this gate:

- Sample N tracks (target ≥1,000 across genres) from a real library; embed with both towers; measure (a) teacher-vs-student cosine per track, (b) top-k neighbor overlap querying teacher-indexed vectors with student query vectors, (c) text-query result overlap.
- Acceptance: median cosine ≥ 0.98 and mean top-10 neighbor overlap ≥ 0.9, recorded with the results in this document when run.
- **Pass** → student registers with the same space identity; no re-embedding; mixed vectors permitted.
- **Fail** → student registers as a distinct space and enters the migration flow above. The 5-6x speedup makes full re-embed tractable on the constrained fleet; this is the fallback, not a blocker.

#### How to run

Prerequisites: start both provider sidecars with the same `INTERNAL_API_SECRET`, make the real local library and its persisted `filePath` references visible to both sidecars, and configure the backend database connection. Run from the repository root:

```bash
cd backend
npx tsx scripts/validateProviderFidelity.ts \
  --baseline-url http://current-vibe-provider:8092 \
  --candidate-url http://vibe-provider-dclap:8092 \
  --sample 1000 \
  --k 10 \
  --output ../provider-fidelity-report.md
```

`--baseline-url` may be omitted when `VIBE_PROVIDER_URL` is configured; otherwise the run fails with a clear requirement for one of those values. The candidate URL is always explicit. The tool uses the vocabulary artifact's term names for text queries, writes the Markdown path plus an adjacent JSON report, and never registers a provider or mutates library data.

The audio comparison is cosine `a·b / (||a|| ||b||)` for each paired track. Neighbor recall is `|topK(A query, A index) ∩ topK(B query, A index)| / k`, excluding the query track. Text-query recall uses the same overlap formula against the baseline audio index. The gate uses inclusive comparisons: median paired cosine `>= 0.98` and mean top-10 neighbor overlap `>= 0.9`.

#### Results

Record real-library runs here when they happen. Do not replace the measured values with synthetic fixtures or upstream validation metrics.

| Run date | Library/sample | Baseline identity | Candidate identity | Median cosine | Mean top-k overlap | Mean text-query overlap | Verdict | Report |
| --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |
| 2026-08-17 | Production library; 50/50 valid; k=5; 0 exclusions; 753449 ms | `clap-music-audioset` / `fae3e9c087f2909c28a09dc31c8dfcdacbc42ba44c70e972b58c1bd1caf6dedd` / 512 | `clap-music-audioset-dclap-student` / `c892c7a8666dfa5adec5f0b76ecdd9b5394f5afa925d1362750309b6b9b96639` / 512 | 0.854375 | 0.668000 | 1.000000 | `distinct_space_required` | [Full report](gate2-report-2026-08-17.md) |

This real-library run used n=50, not the target n≥1,000. The operator deliberately chose the reduced sample and k=5. Chance-level top-5 overlap for a 50-track index is approximately 10%. The observed mean overlap of 0.668000 is far above chance but below the 0.900000 same-space bar. The 0.854375 median cosine also falls well below the 0.980000 bar, so the reduced sample size does not affect the verdict. The exclusion policy passed.

The perfect 1.000000 text-query overlap shows that the teacher-derived text tower remains intact in the student packaging: text queries against the baseline index rank identically. The audio tower remains a distillation approximation. The measured `distinct_space_required` verdict confirms the shipped conservative default. The student remains the distinct `clap-music-audioset-dclap-student` space, and adoption uses the blue/green migration flow. No same-space claim is permitted.

## Rollout phases

1. **Registry + interface — complete.** The historical phase added the space table, backfilled `spaceId` from `model_version`, and extracted the provider HTTP contract over the then-existing torch sidecar.
2. **DCLAP student sidecar — complete.** The historical phase shipped DCLAP default-off, executed Gate 1 mode (b), and enforced the distinct student identity selected by fidelity validation.
3. **Default flip and torch removal — complete.** Blue/green backfill and automatic cutover are implemented. DCLAP is default in Compose/AIO and opt-in in individual Helm mode. The torch path is removed, and the operator transition is documented in `docs/UPGRADING.md`.
4. **Later**: MuQ-MuLan provider (new space, GPU) and hosted tags-level adapters, each their own issue.

## Non-goals

- Replacing the essentia analyzer (BPM/energy/mood) — complementary, unchanged.
- Multi-space simultaneous serving beyond migration grace.
- Browser-side embedding of any kind.

## Open questions

- Student text tower: DCLAP reuses the original CLAP text tower in ONNX — confirm its exported text tower hashes to the same weights as ours before sharing space identity.
- ANN index tuning after initial rollout — the lifecycle picks the list count from the number of vectors, delays training until a space has at least 1,000 vectors, and can be retuned from production recall measurements later.
- Whether provider `/v1/space` should be signed/attested for federation-facing trust, or whether peer space comparison by identity tuple suffices (current position: tuple suffices; vectors are opt-in shared already).
