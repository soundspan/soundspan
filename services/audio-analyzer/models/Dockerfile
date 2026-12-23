# Mirror of the Essentia MusiCNN models that the audio analyzer runs.
#
# The analyzer and All-in-One images copy the models from the published image by
# digest, so their builds do not depend on essentia.upf.edu. Only a build of this
# file contacts that host. docs/DEPLOYMENT.md has the publishing procedure.
#
# The model files are fixed. A different file changes the analysis output and
# forces every library to be analyzed again.
FROM scratch

LABEL org.opencontainers.image.source="https://github.com/soundspan/soundspan" \
    org.opencontainers.image.title="soundspan Essentia model mirror" \
    org.opencontainers.image.description="Unmodified Essentia MusiCNN models. Non-commercial use only. See /licenses/NOTICE.md."

# Create the directories first. ADD --chmod also applies its mode to a directory
# that it creates, and a directory with mode 644 cannot be opened.
WORKDIR /licenses
WORKDIR /models

ADD --chmod=644 --checksum=sha256:cdea0722bcee7f731286843f2233e3aa69887bb5c3e2dce011eff55f38d04f3e \
    https://essentia.upf.edu/models/autotagging/msd/msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:d7382bc60304ea4578c298222968cd8d600c31252c7bf3e90b1f728ebb3ec36d \
    https://essentia.upf.edu/models/classification-heads/mood_happy/mood_happy-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:a5e908cf7f59e8c379ff7c7d138dd85416985fddaebb5de14ca4193200411f61 \
    https://essentia.upf.edu/models/classification-heads/mood_sad/mood_sad-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:1252d28ca7d2204e34e0cdf84a00aa2bc9627a87bdcf923df3aad39cfa69d2d9 \
    https://essentia.upf.edu/models/classification-heads/mood_relaxed/mood_relaxed-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:3b6eb5645e4b47a2ceb28ef3f8612f224640c583048770791b9fc6e8e5627a67 \
    https://essentia.upf.edu/models/classification-heads/mood_aggressive/mood_aggressive-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:765b096300ee1d92103cb0a122fc12c33882166fb94d37875284e82ce06322a1 \
    https://essentia.upf.edu/models/classification-heads/mood_party/mood_party-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:519ee3af8210fe32e021002a0094546aeb6fb5a59d22b7d53c48e4ee1ac9e6cc \
    https://essentia.upf.edu/models/classification-heads/mood_acoustic/mood_acoustic-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:86c109b504fc6cf666c7513d684381a594218a552c3c954f212dd3a9d0c6cdc5 \
    https://essentia.upf.edu/models/classification-heads/mood_electronic/mood_electronic-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:874a4b86afc9e12de3f15a47baf9ff1ac676ace109c56203e26103f2259eb95e \
    https://essentia.upf.edu/models/classification-heads/danceability/danceability-msd-musicnn-1.pb /models/
ADD --chmod=644 --checksum=sha256:eb762cc7ee6751b2ea32179d3716e2d60a1d1a9e615b7e3b8be8a6f79d71675e \
    https://essentia.upf.edu/models/classification-heads/voice_instrumental/voice_instrumental-msd-musicnn-1.pb /models/

ADD --chmod=644 --checksum=sha256:f0c076094cc08acb265ea3304ec522cf331917d19bdd271ed69f10ef174f3ea4 \
    https://essentia.upf.edu/models/LICENSE /licenses/
COPY --chmod=644 NOTICE.md /licenses/
