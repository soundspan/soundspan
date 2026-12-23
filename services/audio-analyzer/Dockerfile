# Audio Analyzer Service - Essentia with TensorFlow (MusiCNN)
# Python 3.11 is the validated interpreter for this analysis stack (Essentia
# dev1389 + NumPy 1.26.4). Essentia dev1389 also publishes CPython 3.12/3.13
# wheels, but moving the interpreter needs a fresh analysis-output validation.
# Keep this base paired with the requirements.lock --python-version target.
FROM python:3.11-slim@sha256:ff05d1a05204fb9f7444c435db8e8ec104e587a413280dc9ffc27a4797554182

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

# Install system dependencies
ARG DEBIAN_REFRESH
RUN apt-get update --error-on=any && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    ffmpeg \
    libchromaprint-tools \
    curl \
    procps \
    libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install ALL Python dependencies from the hash-pinned lock (roadmap F50) so a
# rebuild of this commit resolves the identical transitive tree. requirements.lock
# is compiled from requirements.txt for Python 3.11 (this image's interpreter) and
# captures TensorFlow + essentia-tensorflow (formerly installed inline here) plus
# redis/psycopg2-binary/numpy (formerly installed inline below the model downloads).
# Regenerate: see the header of requirements.lock.
COPY services/audio-analyzer/requirements.lock ./requirements.lock
RUN pip3 install --no-cache-dir --require-hashes -r requirements.lock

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

# Create models directory
RUN mkdir -p /app/models

# Download MusiCNN models from essentia.upf.edu/models/
# Each download is verified against a pinned sha256 digest (roadmap F38); a
# mismatch fails the build immediately instead of shipping a tampered or
# corrupted model. Digests measured 2026-07-11 (see docs/modernization-roadmap.md F38).
# Base embedding model
RUN curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/autotagging/msd/msd-musicnn-1.pb" && \
    echo "cdea0722bcee7f731286843f2233e3aa69887bb5c3e2dce011eff55f38d04f3e  /app/models/msd-musicnn-1.pb" | sha256sum -c -

# Mood classification heads (using MusiCNN embeddings)
RUN curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_happy-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_happy/mood_happy-msd-musicnn-1.pb" && \
    echo "d7382bc60304ea4578c298222968cd8d600c31252c7bf3e90b1f728ebb3ec36d  /app/models/mood_happy-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_sad-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_sad/mood_sad-msd-musicnn-1.pb" && \
    echo "a5e908cf7f59e8c379ff7c7d138dd85416985fddaebb5de14ca4193200411f61  /app/models/mood_sad-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_relaxed-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_relaxed/mood_relaxed-msd-musicnn-1.pb" && \
    echo "1252d28ca7d2204e34e0cdf84a00aa2bc9627a87bdcf923df3aad39cfa69d2d9  /app/models/mood_relaxed-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_aggressive-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_aggressive/mood_aggressive-msd-musicnn-1.pb" && \
    echo "3b6eb5645e4b47a2ceb28ef3f8612f224640c583048770791b9fc6e8e5627a67  /app/models/mood_aggressive-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_party-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_party/mood_party-msd-musicnn-1.pb" && \
    echo "765b096300ee1d92103cb0a122fc12c33882166fb94d37875284e82ce06322a1  /app/models/mood_party-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_acoustic-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_acoustic/mood_acoustic-msd-musicnn-1.pb" && \
    echo "519ee3af8210fe32e021002a0094546aeb6fb5a59d22b7d53c48e4ee1ac9e6cc  /app/models/mood_acoustic-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/mood_electronic-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/mood_electronic/mood_electronic-msd-musicnn-1.pb" && \
    echo "86c109b504fc6cf666c7513d684381a594218a552c3c954f212dd3a9d0c6cdc5  /app/models/mood_electronic-msd-musicnn-1.pb" | sha256sum -c -

# Other classification heads
RUN curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/danceability-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/danceability/danceability-msd-musicnn-1.pb" && \
    echo "874a4b86afc9e12de3f15a47baf9ff1ac676ace109c56203e26103f2259eb95e  /app/models/danceability-msd-musicnn-1.pb" | sha256sum -c - && \
    curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 600 -o /app/models/voice_instrumental-msd-musicnn-1.pb \
    "https://essentia.upf.edu/models/classification-heads/voice_instrumental/voice_instrumental-msd-musicnn-1.pb" && \
    echo "eb762cc7ee6751b2ea32179d3716e2d60a1d1a9e615b7e3b8be8a6f79d71675e  /app/models/voice_instrumental-msd-musicnn-1.pb" | sha256sum -c -

# Verify models downloaded
RUN echo "Models downloaded:" && ls -lh /app/models/

# redis / psycopg2-binary / numpy are already installed from requirements.lock
# above (this formerly-inline install was converted to the lock — roadmap F50).

# Copy application code
COPY services/audio-analyzer/*.py /app/
COPY services/common /app/services/common

# Create non-root user
RUN useradd -m -u 1000 analyzer && \
    chown -R analyzer:analyzer /app

USER analyzer

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
    CMD pgrep -f "python.*analyzer" || exit 1

CMD ["python3", "analyzer.py"]
