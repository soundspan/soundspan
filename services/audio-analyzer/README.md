# Audio Analyzer

The audio analyzer consumes local track jobs and persists MusicCNN/Essentia
features, EBU R128 loudness, and Chromaprint fingerprints.

The image copies the MusiCNN models from a project mirror and checks them against
[`models/SHA256SUMS`](models/SHA256SUMS). See
[Essentia model mirror](../../docs/DEPLOYMENT.md#essentia-model-mirror) and the
[model license notice](models/NOTICE.md).

The analyzer checks each file with `ffprobe` before Essentia opens it. A file that
is empty, or whose first audio cannot be decoded, fails with a reason. A file that
ends early can still pass. Essentia has no decoder for some codecs, such as Opus,
and reads at most two channels. Those songs complete with loudness and a
fingerprint, but without tempo, key and moods.

A file can still crash an analyzer process. The analyzer then runs the unfinished
songs of that batch one at a time. Only the song that was running when the process
stopped uses up a retry. The analyzer keeps its claims on the other songs, so a second
analyzer does not take them. After `MAX_RETRIES` failed attempts, the song stays failed.
When a process cannot start at all, for example because it cannot load the models, no
song uses up a retry. After a batch timeout, the analyzer stops the stuck processes and
starts new ones.

The main loop writes a heartbeat file before each step that can take long and after each
finished song. The health check, `python3 heartbeat.py`, fails when the heartbeat is
older than the longest step plus 300 seconds. That step is the largest of
`BATCH_ANALYSIS_TIMEOUT_SECONDS`, `LOUDNESS_MEASURE_TIMEOUT_SECONDS` and the Redis socket
timeout, so the default limit is 1,200 seconds.

Fingerprinting uses the image-provided `fpcalc` binary. It is silently optional
at runtime: a missing binary logs one warning and does not fail track analysis.
Every computed fingerprint is stored before any external lookup, so later
AcoustID passes do not decode audio again.

Set `ACOUSTID_API_KEY` to enable claim-based AcoustID lookups. The worker limits
requests to three per second, uses bounded timeouts and retries, and stores a
MusicBrainz recording and release-group identity only at score `0.70` or higher.
Without a key, lookup stays disabled and local fingerprint computation continues.

Run the CI-equivalent unit suite from the repository root:

```bash
pytest services/audio-analyzer/tests -q
```
