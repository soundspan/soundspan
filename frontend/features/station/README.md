# station

Controls of the listener's personal station. Home shows a card that starts and
stops it. The Radio page also shows the tuning. Data comes from `/api/station`
through `frontend/lib/api/station.ts`.

The session itself lives in `frontend/lib/station/`, because it wraps the player
for the whole app. `StationProvider` is mounted in
`frontend/components/providers/ConditionalAudioProvider.tsx`.

## Directory Contents

| Path | Role |
| --- | --- |
| `stationLabels.ts` | Words for slider positions |
| `hooks/useStationSettings.ts` | Saved tuning, unsaved edits, the delayed save and the retune of a running station |
| `components/StationCard.tsx` | Start, stop and status |
| `components/StationTuning.tsx` | Variety, energy and source controls |
| `components/StationSlider.tsx` | Labelled slider with named ends |

## Session modules in `frontend/lib/station/`

| Path | Role |
| --- | --- |
| `station-context.tsx` | Provider and `useStation`: status, start, stop and retune |
| `stationControls.ts` | Player actions that end the station, and actions that keep it |
| `stationQueue.ts` | Pure queue rules: tags, low-queue check, removal, shuffle order and the request |
| `stationSession.ts`, `useStationSession.ts` | Stored session per listener |
| `stationMessages.ts` | Notices for the listener |
| `stationRefill.ts`, `useStationLoader.ts` | One bounded request at a time |
| `useStationRefill.ts` | When to refill, and how songs join the queue |
| `useAppliedSources.ts` | Keeps the cached source setting in step with each batch |
| `tuningGate.ts` | Makes a start wait for tuning edits that are not saved yet |
| `useNaturalEnd.ts` | Plays on when songs arrive after the last one ended |
| `StationGroupGuard.tsx` | Ends the station in a Listen Together group |

A new player action that replaces the queue must end the station in
`stationControls.ts`. As a second guard, the station ends when the queue holds
none of its songs.

## Targeted verification commands

```bash
cd frontend
node --test --import tsx tests/unit/stationQueue.test.ts tests/unit/stationRefill.test.ts tests/unit/apiStation.test.ts
node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/personalStation.component.test.ts tests/component/stationTuning.component.test.ts
```

## Update Rule

- When you add files or change behavior here, update this README and the commands above in the same change set.
