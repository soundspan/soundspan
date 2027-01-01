# soundspan™

[![GHCR Image](https://img.shields.io/badge/Image-ghcr.io%2Fsoundspan%2Fsoundspan-0A84FF)](https://ghcr.io/soundspan/soundspan)
[![GitHub Release](https://img.shields.io/github/v/release/soundspan/soundspan?label=Release)](https://github.com/soundspan/soundspan/releases)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)

A self-hosted, on-demand audio streaming platform that spans all of your listening experiences in one place.

soundspan is built for people who want streaming convenience without giving up ownership of their library. Point it at your local music folder, then manage listening, discovery, podcasts, audiobooks, and playlist workflows from one interface. Listen without limits.

> Gratitude: soundspan began from the foundation created by [`Chevron7Locked/kima-hub`](https://github.com/Chevron7Locked/kima-hub). Thank you for the original project and momentum!

<a href="assets/screenshots/web-home.png"><img src="assets/screenshots/web-home.png" width="750"/></a>

---

## Highlights

- Local FLAC, MP3, AAC/M4A, OGG/Opus, WAV, WMA, APE, and WavPack library with automatic enrichment from MusicBrainz, Deezer, ListenBrainz and Last.fm
- YouTube Music and TIDAL gap-fill streaming with per-user OAuth and quality controls, or one [shared TIDAL account](docs/INTEGRATIONS.md#share-one-tidal-account)
- DCLAP ONNX-powered vibe matching and mood mixer presets
- Podcast search/subscribe via RSS with resume, played-state tracking, and mobile skip controls
- [Audiobookshelf integration](docs/INTEGRATIONS.md#audiobookshelf) with indexed library search, playback and progress sync for the owner of the API key
- Shuffle and unranked playlist ordering minimize consecutive tracks by the same artist.
- Audiobook and podcast progress saves retry temporary failures twice while the player stays open. Signing out cancels pending retries.
- Private listening statistics and a year in review in My History, based on your play counts
- Programmatic playlist generation, artist-diversity balancing, and library radio stations. Favorites and Discovery use each listener’s own play history.
- A personal station that keeps the queue going. Tune familiar versus new songs, calm versus energetic, and your library versus all sources.
- Optional artist and genre preferences give new listeners better first recommendations. They stay private and need no provider account.
- Synced lyrics, source/quality badges, and browser/PWA/overlay player flows
- Per-user Last.fm and ListenBrainz scrobbling of finished songs with now-playing updates, from the web player and Subsonic clients
- Unified song search that ranks owned and discoverable songs together, with shareable per-song links. Set an optional future expiry when creating a link.
- Multiple users with isolated playlists, likes, history, and settings, plus admin roles, optional 2FA, and Listen Together group sessions
- Federated library sharing between trusted soundspan instances, opt-in and disabled by default
- Whole-server backup from the Admin page and restore on a fresh install's first-run screen, with no rescan or re-analysis
- OIDC/SSO login with explicit account linking and revocable app passwords for OpenSubsonic clients
- Deezer previews plus Spotify/Deezer playlist import flows and provider track mapping APIs. [Playlist and Soulseek batches](docs/INTEGRATIONS.md#track-mapping-and-playlist-import-apis) accept up to 100,000 entries within provider and request limits.
- [Album downloads](docs/USAGE_GUIDE.md#album-downloads) with separate stop and dismiss controls in Activity. Soulseek batches keep successful results when another track fails.
- [Soulseek searches](docs/INTEGRATIONS.md#soulseek) share a connection. Album batches share [64 search slots per process](docs/INTEGRATIONS.md#soulseek), separate from interactive searches.
- OpenSubsonic-compatible `/rest` API surface for third-party client access, including subscribed podcasts with shared positions

<a href="assets/screenshots/web-library.png"><img src="assets/screenshots/web-library.png" width="750" alt="Library view"/></a>

<a href="assets/screenshots/web-explore.png"><img src="assets/screenshots/web-explore.png" width="750" alt="Explore!"/></a>

<a href="assets/screenshots/web-player-lyrics.png"><img src="assets/screenshots/web-player-lyrics.png" width="750" alt="Player overlay with lyrics and quality badges"/></a>

For the full feature list and release notes, see [`CHANGELOG.md`](CHANGELOG.md).

---

## Quick Start

### One-command install

```bash
docker run -d \
  --name soundspan \
  -p 3030:3030 \
  -v /path/to/your/music:/music \
  -v soundspan_data:/data \
  ghcr.io/soundspan/soundspan:latest
```

Open `http://localhost:3030` and create your account.

The AIO image includes the MusicCNN analyzer and a CPU-first DCLAP ONNX
provider. The backend sends text and audio vibe embedding work to the provider
over container loopback. Its vendored artifacts total a few hundred MB.

Audio analysis and vibe embeddings have independent completion states. A vibe embedding alone cannot complete a stalled audio analysis job.

Analysis runs on the CPU. The images [cannot use a GPU](docs/ADVANCED_ANALYSIS_AND_GPU.md#gpu-support). If your host has little memory, [turn analysis off](docs/DEPLOYMENT.md#hosts-with-little-memory).

For deployment variants, release channels, compose files, and updates, see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

---

## Documentation

- Documentation index (all guides): [`docs/README.md`](docs/README.md)
- Usage guide (navigation, playback, admin): [`docs/USAGE_GUIDE.md`](docs/USAGE_GUIDE.md)
- Deployment modes and updates: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)
- Configuration and security: [`docs/CONFIGURATION_AND_SECURITY.md`](docs/CONFIGURATION_AND_SECURITY.md)
- Backup and restore: [`docs/BACKUP_AND_RESTORE.md`](docs/BACKUP_AND_RESTORE.md)
- OIDC and SSO setup: [`docs/OIDC_SSO.md`](docs/OIDC_SSO.md)
- Environment variables reference: [`docs/ENVIRONMENT_VARIABLES.md`](docs/ENVIRONMENT_VARIABLES.md)
- Integration setup (Lidarr, Soulseek, YouTube Music, TIDAL, OpenSubsonic): [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)
- Audio analysis, vibe embeddings and GPU support: [`docs/ADVANCED_ANALYSIS_AND_GPU.md`](docs/ADVANCED_ANALYSIS_AND_GPU.md)
- Kubernetes deployment: [`docs/KUBERNETES.md`](docs/KUBERNETES.md)
- Reverse proxy and tunnel routing: [`docs/REVERSE_PROXY_AND_TUNNELS.md`](docs/REVERSE_PROXY_AND_TUNNELS.md)
- OpenSubsonic compatibility contract: [`docs/OPENSUBSONIC_COMPATIBILITY.md`](docs/OPENSUBSONIC_COMPATIBILITY.md)
- Subsonic client matrix and mobile guide: [`docs/SUBSONIC_CLIENTS.md`](docs/SUBSONIC_CLIENTS.md)
- Brand usage policy: [`docs/BRAND_POLICY.md`](docs/BRAND_POLICY.md)

---

## Integrations at a Glance

soundspan supports optional integrations for discovery, downloads, and client compatibility:

- Lidarr
- Audiobookshelf
- Soulseek
- YouTube Music
- TIDAL streaming and [downloads](docs/INTEGRATIONS.md#tidal-downloads) with separate listener and admin accounts, or one shared account
- Last.fm and ListenBrainz scrobbling
- AcoustID track identification
- OpenSubsonic-compatible `/rest` API

See the [integration setup and connection test guide](docs/INTEGRATIONS.md#admin-connection-tests) for credential checks and provider setup.

### Integration API quick reference

All integration endpoints below require soundspan auth (session or API key where supported) and admin-enabled integrations.

| Area                                                    | Endpoints                                                                                                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| YouTube Music browse (OAuth-free)                       | `GET /api/browse/ytmusic/charts`, `GET /api/browse/ytmusic/categories`, `GET /api/browse/ytmusic/playlist/:id`                                                         |
| YouTube Music public stream (OAuth-free)                | `GET /api/ytmusic/stream-info-public/:videoId`, `GET /api/ytmusic/stream-public/:videoId`                                                                              |
| YouTube Music search/match (OAuth-free sidecar clients) | `POST /api/ytmusic/search`, `POST /api/ytmusic/match`, `POST /api/ytmusic/match-batch`                                                                                 |
| Mapping/import APIs                                     | `POST /api/browse/playlists/parse`, `GET /api/track-mappings/album/:albumId`, `POST /api/track-mappings/batch`, `POST /api/import/preview`, `POST /api/import/execute` |

---

## Web & PWA

soundspan is browser-first. Use it from your desktop or mobile browser, or install it through your browser's PWA flow for app-like behavior, background playback, media controls, and faster repeat loads.

Signing out clears local credentials and account queries even when the server is unreachable. If the device has saved music, sign-out asks whether to remove it or keep it locked. It does not revoke a previously issued access token on the server.

### On mobile

soundspan's mobile story is deliberate: there is no native app, and none is planned. Install the PWA for the full soundspan experience, including [saved music that plays without a connection](docs/USAGE_GUIDE.md#playing-music-without-a-connection). Use a Subsonic client when you want native ergonomics — background and automatic downloads, Android Auto / CarPlay, and platform audio integration through the OpenSubsonic-compatible `/rest` API. Both are first-class.

A per-client compatibility matrix (Symfonium, Tempo, DSub2000, Ultrasonic, play:Sub), connection quickstart, and the extension roadmap live in [`docs/SUBSONIC_CLIENTS.md`](docs/SUBSONIC_CLIENTS.md). The authoritative protocol contract is [`docs/OPENSUBSONIC_COMPATIBILITY.md`](docs/OPENSUBSONIC_COMPATIBILITY.md).

### Android TV

soundspan includes a TV-optimized browser interface with D-pad/remote navigation and a persistent now-playing bar.

---

## Architecture

soundspan consists of several cooperating services:

```mermaid
graph TD
    Browser["Your Browser"]
    FE["Frontend<br/>(Next.js :3030)"]
    BE["Backend<br/>(Express.js :3006)"]
    BW["Backend Worker<br/>(Schedulers/queues)"]
    Music["Music Library<br/>(Your Files)"]
    PG["PostgreSQL"]
    RD["Redis"]
    YT["YT Music<br/>:8586 (Opt.)"]
    TD["TIDAL Sidecar<br/>:8585 (Opt.)"]
    VP["DCLAP ONNX Provider<br/>:8092"]
    Lidarr["Lidarr<br/>(Optional)"]
    ABS["Audiobookshelf<br/>(Optional)"]
    PEER["Peer soundspan<br/>(Optional)"]
    IDP["OIDC Identity Provider<br/>(Optional)"]

    Browser --> FE
    FE --> BE
    Music <--> BE
    BW --> PG
    BW --> RD
    BE <--> YT
    BE <--> TD
    BE -->|text/audio embeddings| VP
    BE <--> Lidarr
    BE <--> ABS
    BE <-->|HTTPS federation| PEER
    BE -->|HTTPS OIDC| IDP
    BE --> PG
    BE --> RD
```

| Component           | Purpose                                           | Default Port         |
| ------------------- | ------------------------------------------------- | -------------------- |
| Frontend            | Web interface (Next.js)                           | 3030                 |
| Backend             | API server (Express.js)                           | 3006                 |
| Backend Worker      | Background queues, processors, and scheduled jobs | 3010 health endpoint |
| PostgreSQL          | Primary database (with pgvector and pg_trgm)      | 5432                 |
| Redis               | Cache and queue backend                           | 6379                 |
| TIDAL Sidecar       | TIDAL streaming/download proxy                    | 8585                 |
| YT Music Streamer   | YouTube Music streaming proxy                     | 8586                 |
| Audio Analyzer      | MusiCNN analysis and local Chromaprint fingerprints; optional AcoustID lookup | —                    |
| DCLAP Vibe Provider | ONNX text/audio embedding service                 | 8092 (internal)      |

---

## Roadmap

- Automatic and background saving for offline playback in the PWA

---

## Disclaimer

soundspan is a self-hosted music management tool intended for content you own or can legally access.

For optional third-party integrations (YouTube Music, TIDAL, Soulseek):

- You are responsible for compliance with applicable terms and laws
- soundspan is not affiliated with Google, YouTube, TIDAL, or Soulseek
- Streaming/downloading features require your own valid subscriptions where applicable

soundspan is provided "as is" without warranty.

Trademark disclaimer: soundspan is an open-source project. All product names, logos, and brands are property of their respective owners.

---

## License

soundspan is released under the [GNU General Public License v3.0](LICENSE).

The audio analyzer and All-in-One images include Essentia MusiCNN models from the Music Technology Group, Universitat Pompeu Fabra. These models have a separate license that allows non-commercial use only. See the [model notice](services/audio-analyzer/models/NOTICE.md).

---

## Acknowledgments

- [Last.fm](https://www.last.fm/), [Deezer](https://www.deezer.com/) and [ListenBrainz](https://listenbrainz.org/) - artist recommendations and metadata
- [MusicBrainz](https://musicbrainz.org/) - music metadata
- [iTunes Search API](https://developer.apple.com/library/archive/documentation/AudioVideo/Conceptual/iTuneSearchAPI/) - podcast discovery
- [Deezer](https://developers.deezer.com/) - preview and browse sources
- [Fanart.tv](https://fanart.tv/) - artist imagery
- [Lidarr](https://lidarr.audio/) - music collection management
- [Audiobookshelf](https://www.audiobookshelf.org/) - audiobook/podcast server
- [TIDAL](https://tidal.com/) - streaming and downloads
- [tiddl](https://github.com/oskvr37/tiddl) - TIDAL API library
- [ytmusicapi](https://github.com/sigma67/ytmusicapi) - YouTube Music API wrapper
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) - stream extraction

---

## Contributing

Bug reports, ideas and pull requests are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) lists the checks for each type of change and how soon you can expect an answer.

---

## Support

1. Check existing [Issues](https://github.com/soundspan/soundspan/issues)
2. Open a new issue with setup details and reproduction steps
3. Include relevant logs from `docker compose logs`
