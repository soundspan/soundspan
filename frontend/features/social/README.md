# Social Feature Domain

Start-here guide for `frontend/features/social`.

## Start Here

1. Route entrypoints: `frontend/app/page.tsx` (the "From your peers" shelf), `frontend/app/peer-playlists/[peerId]/[remoteId]/page.tsx` (peer playlist detail), `frontend/app/playlists/page.tsx` (peer playlists in the list).
2. Peer presence in the Activity panel lives in `frontend/components/activity/PeerPresenceSection.tsx` (rendered by `frontend/components/activity/SocialTab.tsx`), fed by `frontend/hooks/useSocialPresence.ts`.
3. Targeted verification commands:

- `(cd frontend && node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/peerPresenceSection.component.test.ts)`
- `npm --prefix backend test -- federationPeerPlaylists federationPresence social`

## Scope

Cross-peer social surfaces (federation phase 0): browsing public playlists shared by federated peers (`hooks/usePeerPlaylists.ts`, `components/PeerPlaylistsShelf.tsx`) and the peer presence roster. The API boundary is `frontend/lib/api/peerPlaylists.ts`. The social settings (presence/listening toggles) live in the `settings` domain; "Share online presence" covers both this instance and federated peers.
