# Essentia ARM64 wheel

This image holds one file: a wheel of `essentia-tensorflow` 2.1b6.dev1485 for
Linux ARM64 and CPython 3.14. Essentia is a library of the Music Technology Group,
Universitat Pompeu Fabra. This wheel is not an official Essentia release, and the
Music Technology Group does not support it.

## License

Essentia has the GNU Affero General Public License, version 3. The full text is in
`COPYING.txt` in this folder and inside the wheel.

## Source

- Essentia: commit `b0471014132a3ad5707a2cc32fe8e3dcac342b9f` of
  <https://github.com/MTG/essentia>, from pull request 1542. The Essentia source
  code is not modified.
- Build steps: `.github/workflows/essentia-arm-wheel.yml` of
  <https://github.com/soundspan/soundspan>. The build changes only the download
  scripts, to verify the checksum of each source archive.

## Libraries inside the wheel

| Library          | Version | License            | Source                                                                                                    |
| ---------------- | ------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| TensorFlow C API | 2.21.0  | Apache-2.0         | <https://github.com/tensorflow/tensorflow/tree/v2.21.0>, binary from the Homebrew `libtensorflow` package |
| FFmpeg           | 7.1.1   | LGPL-2.1-or-later  | <https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.gz>                                                         |
| FFTW             | 3.3.10  | GPL-2.0-or-later   | <https://www.fftw.org/fftw-3.3.10.tar.gz>                                                                 |
| LAME             | 3.100   | LGPL-2.0-or-later  | <https://sourceforge.net/projects/lame/files/lame/3.100/>                                                 |
| TagLib           | 1.11.1  | LGPL-2.1 or MPL-1.1 | <https://taglib.github.io/releases/taglib-1.11.1.tar.gz>                                                 |
| Chromaprint      | 1.5.1   | LGPL-2.1-or-later  | <https://github.com/acoustid/chromaprint/releases/tag/v1.5.1>                                             |
| libsamplerate    | 0.1.9   | BSD-2-Clause       | <https://github.com/libsndfile/libsamplerate/releases/tag/0.1.9>                                          |
| Eigen            | 3.3.7   | MPL-2.0            | <https://gitlab.com/libeigen/eigen/-/tree/3.3.7>                                                          |
| libyaml          | 0.1.5   | MIT                | <https://pyyaml.org/download/libyaml/yaml-0.1.5.tar.gz>                                                   |
| zlib             | 1.2.12  | Zlib               | <https://zlib.net/fossils/zlib-1.2.12.tar.gz>                                                             |
| libdrm           | system  | MIT                | From the `manylinux_2_28` build image |

`scripts/essentia-arm/source-sha256sums.txt` in the soundspan repository has the
checksums of the source archives.
