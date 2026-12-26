#!/bin/sh
# Install a hash-pinned analyzer lock. On ARM64, take essentia-tensorflow from the
# soundspan wheel, because PyPI has no Linux ARM64 wheel of it.
#
# Usage: install.sh LOCK_FILE WHEEL_DIRECTORY
set -eu

lock_file=$1
wheel_directory=$2
machine=$(uname -m)

case "$machine" in
    x86_64)
        python3 -m pip install --no-cache-dir --require-hashes -r "$lock_file"
        ;;
    aarch64)
        (cd "$wheel_directory" && sha256sum --strict -c SHA256SUMS)
        remaining_lock=$(mktemp)
        # An entry is its "name==version" line plus the indented lines below it.
        awk '/^[^[:space:]]/ { skip = /^essentia-tensorflow==/ } !skip' \
            "$lock_file" > "$remaining_lock"
        python3 -m pip install --no-cache-dir --require-hashes -r "$remaining_lock"
        rm -f "$remaining_lock"
        # Install the verified file only, not every wheel in the directory.
        wheel=$(awk 'NR == 1 { print $2 } END { if (NR != 1) exit 1 }' "$wheel_directory/SHA256SUMS")
        python3 -m pip install --no-cache-dir --no-index --no-deps "$wheel_directory/$wheel"
        # The lock was resolved with the PyPI wheel. Prove that it also fits this one.
        python3 -m pip check
        ;;
    *)
        echo "No Essentia wheel for ${machine}." >&2
        exit 1
        ;;
esac
