# Settings Feature Domain

Start-here guide for `frontend/features/settings`.

## Start Here

1. Route entrypoints: `frontend/app/settings/page.tsx`, `frontend/app/admin/page.tsx`
2. Primary tests and route entrypoints for this domain are listed below.
3. Targeted verification commands:
- `npm --prefix backend test -- --runInBand src/routes/__tests__/settingsDisplayNameCompat.test.ts src/routes/__tests__/systemSettingsRuntime.test.ts src/routes/__tests__/deviceLinkRuntime.test.ts`
- `npm --prefix frontend run lint`
- `npm --prefix frontend run test:component`

## Directory Contents

| Path | Kind |
| --- | --- |
| `components/sections/AccountSection.tsx` | components |
| `components/sections/AppPasswordsPanel.tsx` | Loads validated metadata for the signed-in listener. An invalid list offers a retry. Only creation reveals a password. Dismissal, revocation or a change of listener closes that display. Each row owns its confirmation. |
| `components/sections/AIServicesSection.tsx` | components |
| `components/sections/APIKeysSection.tsx` | components |
| `components/sections/AudiobookshelfSection.tsx` | components |
| `components/sections/AudiobookshelfProgressRow.tsx` | Names the one user whose audiobook progress goes to Audiobookshelf. |
| `components/sections/BackupSection.tsx` | components |
| `components/sections/CacheSection.tsx` | components |
| `components/sections/DownloadPreferencesSection.tsx` | components |
| `components/sections/downloadSourceConfig.ts` | components |
| `components/sections/DownloadServicesSection.tsx` | components |
| `components/sections/FederationSection.tsx` | components |
| `components/sections/federationPairing.tsx` | components |
| `components/sections/federationPeerSettings.tsx` | components |
| `components/sections/EditUserModal.tsx` | Edit one user's account, role and album-request policy. The policy shows only for the User role while music requests are on. |
| `components/sections/FederationHealthPanel.tsx` | components |
| `components/sections/IntegrationsSection.tsx` | components |
| `components/sections/LibraryHealthSection.tsx` | components |
| `components/sections/libraryHealthDetails.tsx` | components |
| `components/sections/LibrarySafetySection.tsx` | components |
| `components/sections/LidarrSection.tsx` | components |
| `components/sections/LinkedIdentitiesPanel.tsx` | components |
| `components/sections/ListeningPreferencesRow.tsx` | Account row that links to the [listening preferences](../listening-preferences/README.md) page |
| `components/sections/playbackHistoryConfig.ts` | components |
| `components/sections/PlaybackHistorySection.tsx` | components |
| `components/sections/PlaybackSourcesSection.tsx` | components |
| `components/sections/QueueDashboardSection.tsx` | components |
| `components/sections/PlaybackSection.tsx` | components |
| `components/sections/SavePlaysRow.tsx` | Toggle that saves the songs users finish, shared by the TIDAL and YouTube Music sections. It is unavailable while music requests are off. |
| `components/sections/ScrobblingSection.tsx` | components |
| `components/sections/SocialSection.tsx` | components |
| `components/sections/SignInSecuritySection.tsx` | components |
| `components/sections/SoulseekSection.tsx` | components |
| `components/sections/StoragePathsSection.tsx` | components |
| `components/sections/TidalSection.tsx` | Admin download connection, sharing with all users, audio quality and file naming preferences |
| `components/sections/tidalQuality.ts` | Audio quality choices for both TIDAL accounts |
| `components/sections/TidalStreamingSection.tsx` | Listener-specific device linking. Hidden while an admin shares the TIDAL account. Successful provider changes retire cached TIDAL matches and Explore data in this browser and refresh active status reads. |
| `components/sections/UserManagementSection.tsx` | components |
| `components/sections/usePurgeProgress.ts` | components |
| `components/sections/YouTubeMusicSection.tsx` | System OAuth settings and optional listener sign-in. Public playback stays available without a personal connection. |
| `components/ui/ConnectionCard.tsx` | components |
| `components/ui/DeviceAuthLinkPanel.tsx` | components |
| `components/ui/index.ts` | components |
| `components/ui/InfoTooltip.tsx` | components |
| `components/ui/IntegrationCard.tsx` | components |
| `components/ui/ProfilePictureUpload.tsx` | components |
| `components/ui/SettingsInput.tsx` | components |
| `components/ui/SettingsLayout.tsx` | components |
| `components/ui/SettingsRow.tsx` | components |
| `components/ui/SettingsSection.tsx` | components |
| `components/ui/SettingsSelect.tsx` | components |
| `components/ui/SettingsSidebar.tsx` | components |
| `components/ui/SettingsToggle.tsx` | components |
| `components/ui/settingsFieldStyles.ts` | shared settings-field styles |
| `hooks/settingsHydration.ts` | hooks |
| `hooks/useAPIKeys.ts` | hooks |
| `hooks/useConnectionTest.ts` | hooks |
| `hooks/useListenerProviderLink.ts` | Link and disconnect the current listener. Retire pending clipboard and timer work when the provider state changes. |
| `hooks/useProviderDeviceAuth.ts` | Checks provider links and browser session ownership. Each TIDAL or YouTube Music `slowDown` reply adds five seconds to all remaining polling intervals for that code. |
| `hooks/useSettingsData.ts` | Load the signed-in listener’s preferences before opening the editor. Save only edited fields. Keep later edits during a save or picture refresh. Returning to Settings in the same tab waits for an earlier save to finish. A session change retires the draft. |
| `hooks/useSystemSettings.ts` | Load and save the admin settings. Keeps the edits apart from the loaded settings. |
| `hooks/settingsChanges.ts` | Select what a save sends: the settings that differ from their loaded value, and the settings linked to them, such as a server and its key. A new setting needs no entry. Add it to `LINKED_SETTINGS` only when it must go together with another one. |
| `hooks/useTwoFactor.ts` | hooks |
| `editUserForm.ts` | Pure form state for the user edit window: stored values, request-limit checks and the fields that changed |
| `lastFmScrobblingCopy.ts` | root |
| `types.ts` | Listener preferences and profile metadata. The [settings API](../../lib/api/userSettings.ts) discards provider credentials and excludes read-only fields from updates. |

## Update Rule

- When adding/removing significant files or changing behavior in this domain, update or verify this README and keep the targeted commands below accurate in the same change set.
