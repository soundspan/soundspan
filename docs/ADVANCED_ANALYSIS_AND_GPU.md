# Advanced Analysis and GPU Guide

This guide covers the MusiCNN analyzer, DCLAP vibe embeddings and GPU support.

## Essentia MusiCNN Platform Matrix

The split analyzer image and the AIO image use the same validated runtime matrix:

| Component | `amd64` | `arm64` |
| --- | --- | --- |
| Python | 3.14 (Debian trixie) | 3.14 (Debian trixie) |
| `essentia-tensorflow` | 2.1b6.dev1438 | 2.1b6.dev1485 |
| TensorFlow C runtime embedded in the Essentia wheel | 2.5.0 | 2.21.0 |
| NumPy | 2.5.5 | 2.5.5 |
| redis-py | 8.1.0 | 8.1.0 |

PyPI has no Linux `arm64` wheel, so soundspan
[builds one from source](DEPLOYMENT.md#essentia-arm64-wheel). The analysis code is the
same in both versions. Tempo, key, moods and mood tags match between them in the
comparison songs.

The [`essentia-tensorflow` 2.1b6.dev1438 release](https://pypi.org/project/essentia-tensorflow/2.1b6.dev1438/#files)
provides CPython 3.14 wheels only, so the interpreter and this version move
together. The Essentia wheel declares no Python TensorFlow dependency and runs
every MusiCNN graph through the TensorFlow C runtime that it bundles.
The images do not install the Python `tensorflow` package. It would not change
inference, and it pins Keras and protobuf releases with unfixable advisories.

Treat these versions as one tested deployment set. After changing the analyzer
manifest, regenerate both `services/audio-analyzer/requirements.lock` and
`requirements-aio.lock` using the commands in their headers and validate the
same committed model in both images.

## AIO Vibe Embeddings

The AIO image embeds the CPU-first DCLAP ONNX provider on internal port `8092`.
The backend defaults `VIBE_PROVIDER_URL` to `http://localhost:8092` and drives
both text and audio embedding through that provider. The image vendors the three
checked ONNX artifacts and offline tokenizer snapshot, totaling a few hundred
MB.
Existing libraries move to the DCLAP embedding space through the backend's
automatic blue/green migration.

## DCLAP Vibe Embeddings

The DCLAP ONNX provider generates text and audio embeddings for similarity and
vibe workflows. It is the default provider in split-stack Compose deployments.
The backend calls it over HTTP through `VIBE_PROVIDER_URL`; the provider does
not need PostgreSQL or Redis credentials.

### Requirements

- CPU only; see [GPU support](#gpu-support)
- Read-only access to the same `/music` library mounted by the backend
- The same `INTERNAL_API_SECRET` used by the backend

### Configuration

| Variable                      | Default                           | Description                                               |
| ----------------------------- | --------------------------------- | --------------------------------------------------------- |
| `VIBE_PROVIDER_URL`           | `http://vibe-provider-dclap:8092` | Provider base URL used by the backend and worker.         |
| `DCLAP_HTTP_PORT`             | `8092`                            | Internal HTTP port; Compose does not publish it.          |
| `DCLAP_ONNX_INTRA_OP_THREADS` | `1`                               | ONNX Runtime intra-operation CPU thread limit.            |
| `DCLAP_MODEL_IDLE_TIMEOUT`    | `300`                             | Seconds before idle models unload; `0` keeps them loaded. |

The provider decodes a bounded waveform under a two-request limit, then creates
and consumes mel segments lazily during serialized inference. It embeds at most
the first 1,800 seconds of each track. This cap is immutable because it is part
of the embedding-space preprocessing contract; changing it requires a new
declared space and a managed vector migration. A leftover
`DCLAP_MAX_AUDIO_SECONDS` environment variable is ignored with a warning.

### Usage

The provider starts by default with `docker-compose.yml`, and Compose points the
backend and worker at its internal service URL:

```bash
docker compose up -d
docker compose --profile worker up -d
```

Custom and bare-metal deployments must run the `vibe-provider-dclap` service,
mount the library read-only at `/music`, and set `VIBE_PROVIDER_URL` on every
backend process that handles vibe work.

### API endpoints

| Endpoint | Method | Description |
| --- | --- | --- |
| `/api/vibe/similar/:trackId` | GET | Similar tracks for source track |
| `/api/vibe/search` | POST | Text-to-vibe search |
| `/api/vibe/status` | GET | Embedding progress/status |

## GPU Support

The published images cannot use a GPU. Audio analysis and vibe embeddings run on
the CPU. `docker run --gpus all`, a GPU reservation in Compose and the chart's
`gpu` values do not make analysis faster.

| Program | Image | Why it stays on the CPU |
| --- | --- | --- |
| MusiCNN analyzer | `amd64` | The bundled TensorFlow library supports CUDA, but it needs the CUDA 11 and cuDNN 8 libraries. The images do not contain them, and the NVIDIA Container Toolkit adds only the driver. |
| MusiCNN analyzer | `arm64` | The bundled TensorFlow library is a CPU build. |
| DCLAP vibe provider | both | The provider uses only the CPU backend of ONNX Runtime. |

To analyze more songs at the same time, increase `Audio Analysis Workers` in the
admin settings. Each worker loads its own models, so it needs more memory.

---

## See also

- [Deployment Guide](DEPLOYMENT.md) — Docker and compose deployment options
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Analyzer env var reference
- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Environment config and security hardening
