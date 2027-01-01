# Audio Analyzer Service - Essentia with TensorFlow (MusiCNN)

# PyPI has an Essentia wheel for amd64 only. The ARM64 build takes the wheel that
# soundspan builds from source; the amd64 build does not download it.
FROM scratch AS essentia-wheel-amd64
WORKDIR /wheels
WORKDIR /licenses

FROM ghcr.io/soundspan/soundspan-essentia-arm64:2.1b6.dev1485-cp314-1@sha256:7cf7acf14201e4576393f89ed804c560b91533c3ec5a59bff9fdf4c0928ca9af AS essentia-wheel-arm64

FROM essentia-wheel-${TARGETARCH} AS essentia-wheel

# Python 3.14 is the validated interpreter for this analysis stack (Essentia
# dev1438 + NumPy 2). Essentia dev1438 publishes CPython 3.14 wheels only.
# Moving the interpreter needs a fresh analysis-output validation.
# Keep this base paired with the requirements.lock --python-version target.
FROM python:3.14-slim@sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0

# Avoid interactive prompts
ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=UTC

# CPU thread limiting for TensorFlow and numerical libraries
# Prevents each worker from using all CPU cores
# Override with docker-compose environment variables
ENV TF_NUM_INTRAOP_THREADS=1 \
    TF_NUM_INTEROP_THREADS=1 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    NUMEXPR_MAX_THREADS=1 \
    THREADS_PER_WORKER=1

# Install system dependencies. The Essentia extension links to libatomic1, which
# slim images do not include.
ARG DEBIAN_REFRESH
RUN apt-get update --error-on=any && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    ffmpeg \
    libchromaprint-tools \
    curl \
    procps \
    libgomp1 \
    libatomic1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install ALL Python dependencies from the hash-pinned lock (roadmap F50) so a
# rebuild of this commit resolves the identical transitive tree. requirements.lock
# is compiled from requirements.txt for Python 3.14 (this image's interpreter) and
# captures TensorFlow + essentia-tensorflow (formerly installed inline here) plus
# redis/psycopg2-binary/numpy (formerly installed inline below the model downloads).
# Regenerate: see the header of requirements.lock.
COPY services/audio-analyzer/requirements.lock ./requirements.lock
COPY --from=essentia-wheel /wheels/ /tmp/essentia-arm64/
COPY --from=essentia-wheel /licenses/ /app/licenses/essentia-arm64/
COPY services/audio-analyzer/essentia-arm64/SHA256SUMS services/audio-analyzer/essentia-arm64/install.sh /tmp/essentia-arm64/
RUN /tmp/essentia-arm64/install.sh requirements.lock /tmp/essentia-arm64 \
    && rm -rf /tmp/essentia-arm64

# pip, setuptools, and wheel are build-time tooling only; nothing in the lock
# imports them at runtime. Removing them from the runtime image drops the base
# image's copies and their vendored dependencies (msgpack, jaraco.context,
# wheel) from the scan surface alongside the other removed network tools.
RUN python3 -m pip uninstall -y setuptools wheel pip

# Verify the Essentia package and its bundled TensorFlow C runtime are present.
# The image deliberately has no Python `tensorflow` package (#717): MusiCNN runs
# through Essentia's embedded libtensorflow.
# Avoid importing `essentia.standard` at build time; some build environments can
# fail entropy initialization (`random_device could not be read`) despite runtime
# pods working normally.
RUN python3 -c "import glob, importlib.util, os, site; assert importlib.util.find_spec('essentia') is not None; assert importlib.util.find_spec('tensorflow') is None; libs = glob.glob(os.path.join(site.getsitepackages()[0], 'essentia_tensorflow.libs', 'libtensorflow-*.so*')); assert libs, 'Essentia TensorFlow C runtime missing'; print('Essentia TensorFlow C runtime:', os.path.basename(libs[0]))"

# Copy the MusiCNN models from the project mirror, so a build does not depend on
# the upstream host. services/audio-analyzer/models/ holds the mirror's Dockerfile,
# license notice and checksums. The checksums come from this repository, so a
# changed mirror fails the build.
COPY --from=ghcr.io/soundspan/soundspan-essentia-models:musicnn-1@sha256:844bb0ff92310cd67182645e9e7ac242239045cbefd5dc824a88b31e0f396a47 \
    /models/ /app/models/
COPY --from=ghcr.io/soundspan/soundspan-essentia-models:musicnn-1@sha256:844bb0ff92310cd67182645e9e7ac242239045cbefd5dc824a88b31e0f396a47 \
    /licenses/ /app/licenses/essentia-models/
COPY services/audio-analyzer/models/SHA256SUMS /app/models/
RUN cd /app/models && sha256sum --strict -c SHA256SUMS

# redis / psycopg2-binary / numpy are already installed from requirements.lock
# above (this formerly-inline install was converted to the lock — roadmap F50).

# Copy application code
COPY services/audio-analyzer/*.py /app/
COPY services/common /app/services/common

# Create non-root user
RUN useradd -m -u 1000 analyzer && \
    chown -R analyzer:analyzer /app && \
    python3 -m compileall -q /app

ENV PYTHONDONTWRITEBYTECODE=1
# An arbitrary UID (OpenShift restricted-v2) has no passwd entry or home.
ENV HOME=/tmp
ENV XDG_CACHE_HOME=/tmp/.cache

USER 1000

# Health check: the age of the heartbeat that the main loop writes. The start period
# covers the Essentia import on a slow processor.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD ["python3", "/app/heartbeat.py"]

CMD ["python3", "analyzer.py"]
