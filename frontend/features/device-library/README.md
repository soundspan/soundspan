# device-library

The page `/on-this-device`, the controls that save music, and the sign-out question. The logic lives in `frontend/lib/deviceLibrary/`, because the player, the API client and the sign-in state use it too. The design is in [`docs/designs/device-library.md`](../../../docs/designs/device-library.md).

## Directory Contents

| Path | Role |
| --- | --- |
| `deviceLibraryModel.ts` | Pure album grouping, save progress, labels and messages |
| `deviceLibraryContext.ts` | Context for saved covers and the sign-out question |
| `deviceActions.ts` | Runs a change of saved music and reports a failure |
| `hooks/useDeviceLibrary.ts` | Follows the state of the open account |
| `hooks/useSaveToDevice.ts` | Saves tracks and tells the listener what happens |
| `hooks/useDeviceArtworkUrls.ts` | Object URLs of saved covers |
| `components/DeviceLibraryProvider.tsx` | Opens the library after sign-in, catches up after a reconnect and hosts the sign-out dialog |
| `components/DeviceLibraryView.tsx` | Page body, online and offline |
| `components/OfflineLibraryLayout.tsx` | The app without a server, and the locked notice |
| `components/SaveToDeviceButton.tsx` | Album control with progress |
| `components/SavedAlbumList.tsx` | Saved albums and tracks |
| `components/TransferList.tsx` | Unfinished saves with retry and cancel |
| `components/DeviceSettingsPanel.tsx` | Budget, quality, free space and persistence |
| `components/SignOutDialog.tsx` | Remove or keep saved music |

## Logic in `frontend/lib/deviceLibrary/`

| Path | Role |
| --- | --- |
| `runtime.ts` | Composition for the browser. The only file that reads globals |
| `library.ts` | State of the open account and the transfer queue |
| `transferRunner.ts`, `transferPolicy.ts` | One transfer, and its decisions |
| `updateLock.ts` | One lock for all tabs, so that no service worker update happens during a transfer. Without the Web Locks API, only the current tab is checked |
| `storage.ts`, `indexedDbStorage.ts` | Storage interface and its IndexedDB implementation |
| `observedStorage.ts` | Reports every change of the saved files |
| `types.ts` | Shared types |
| `access.ts`, `scope.ts`, `accountKey.ts` | Offline access, scopes and the session marker |
| `connection.ts` | Whether the server can be reached |
| `firstIndex.ts` | Lets the player wait for the list of saved files after a launch |
| `fileUrls.ts` | Object URLs for the player |
| `offlineQueue.ts` | Next saved track in queue order |
| `playOutbox.ts` | Waiting plays and their delivery |
| `offlineArtwork.ts` | Covers for the player without a server |
| `artworkFiller.ts` | Saves covers |
| `appShell.ts`, `workerRequest.ts` | Asks the service worker to keep the offline page, and the message it uses |
| `support.ts` | Browser requirements |

## Targeted verification commands

```bash
cd frontend
node --test --import tsx tests/unit/deviceLibrary*.test.ts tests/unit/serviceWorkerDeviceShell.test.ts
node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/deviceLibraryPage.component.test.ts tests/component/offlineAuth.component.test.ts tests/component/audioPlaybackOrchestrator.component.test.ts
npm run build
npx playwright test --config=playwright.required.config.ts --reporter=list tests/e2e/required/deviceLibrary.journey.ts
```
