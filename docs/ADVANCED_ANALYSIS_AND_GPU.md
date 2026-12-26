# Advanced Analysis and GPU Guide

This guide covers DCLAP vibe embeddings and optional GPU acceleration for the
MusiCNN analyzer.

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
MB, instead of installing torch or downloading the former 2.35 GB checkpoint.
Existing libraries move to the DCLAP embedding space through the backend's
automatic blue/green migration.

## DCLAP Vibe Embeddings

The DCLAP ONNX provider generates text and audio embeddings for similarity and
vibe workflows. It is the default provider in split-stack Compose deployments.
The backend calls it over HTTP through `VIBE_PROVIDER_URL`; the provider does
not need PostgreSQL or Redis credentials.

### Requirements

- CPU-only runtime; GPU passthrough is not supported or required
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

## GPU Acceleration (Optional)

GPU acceleration applies only to the MusiCNN analyzer. The DCLAP vibe provider
is CPU-only.

### Requirements

- NVIDIA GPU with CUDA support
- Host NVIDIA drivers (`nvidia-smi` should work)
- NVIDIA Container Toolkit

### Install NVIDIA Container Toolkit

Fedora / Nobara / RHEL:

```bash
curl -s -L https://nvidia.github.io/libnvidia-container/stable/rpm/nvidia-container-toolkit.repo | sudo tee /etc/yum.repos.d/nvidia-container-toolkit.repo && sudo dnf install -y nvidia-container-toolkit && sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker
```

Ubuntu / Debian:

```bash
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg && curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list && sudo apt-get update && sudo apt-get install -y nvidia-container-toolkit && sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker
```

### Verify host setup

```bash
# NVIDIA driver
nvidia-smi

# Container runtime
nvidia-container-runtime --version
```

### Enable GPU

AIO container (GPU access applies to compatible analyzer workloads; the embedded
DCLAP provider remains CPU-only):

```bash
docker run -d --gpus all -p 3030:3030 -v /path/to/music:/music -v soundspan_data:/data ghcr.io/soundspan/soundspan:latest
```

Compose split stack:

Uncomment the `devices` block under `audio-analyzer` in `docker-compose.yml`:

```yaml
reservations:
  memory: 2G
  devices:
    - driver: nvidia
      count: 1
      capabilities: [gpu]
```

Then restart:

```bash
docker compose up -d
```

### Verify GPU detection

```bash
# MusiCNN analyzer
docker logs soundspan_audio_analyzer 2>&1 | grep -i gpu
```

Expected example: `TensorFlow GPU detected`.
If logs show CPU-only mode, GPU passthrough is not active.

---

## See also

- [Deployment Guide](DEPLOYMENT.md) — Docker and compose deployment options
- [Environment Variables](ENVIRONMENT_VARIABLES.md) — Analyzer env var reference
- [Configuration and Security](CONFIGURATION_AND_SECURITY.md) — Environment config and security hardening
