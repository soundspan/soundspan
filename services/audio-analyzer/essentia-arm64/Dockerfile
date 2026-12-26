# The Linux ARM64 wheel of essentia-tensorflow that the ARM images install.
#
# Essentia publishes no such wheel, so soundspan builds one from source with
# .github/workflows/essentia-arm-wheel.yml. docs/DEPLOYMENT.md has the publishing
# procedure. The build needs a named context "wheel" that holds the wheel file.
FROM scratch

LABEL org.opencontainers.image.source="https://github.com/soundspan/soundspan" \
    org.opencontainers.image.title="soundspan Essentia ARM64 wheel" \
    org.opencontainers.image.description="essentia-tensorflow for Linux ARM64 and CPython 3.14, built from source. See /licenses/NOTICE.md." \
    org.opencontainers.image.licenses="AGPL-3.0-only"

WORKDIR /licenses
WORKDIR /wheels

COPY --chmod=644 --from=wheel essentia_tensorflow-2.1b6.dev1485-cp314-cp314-manylinux_2_28_aarch64.whl /wheels/
COPY --chmod=644 SHA256SUMS /wheels/
ADD --chmod=644 --checksum=sha256:857d4e8afe59718161905db0295c7e09d00674e0be844c2a0500465afbe06521 \
    https://raw.githubusercontent.com/MTG/essentia/b0471014132a3ad5707a2cc32fe8e3dcac342b9f/COPYING.txt /licenses/
COPY --chmod=644 NOTICE.md /licenses/
