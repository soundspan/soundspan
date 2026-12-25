# releases

New and upcoming releases of the artists that the listener follows. Explore shows
one row, and Release Radar (`/releases`) shows everything. Data comes from
`/api/recommendations/releases` and `/api/releases` through
`frontend/lib/api/recommendations.ts`.

## Directory Contents

| Path | Role |
| --- | --- |
| `releaseText.ts` | Release day in the listener's calendar, and the text under a title |
| `hooks/useReleases.ts` | Both lists, hiding a release, and lazy covers. A list asks again every 15 seconds while the server looks up an artist for the first time |
| `hooks/useReleaseAcquisition.ts` | The one action of a card: download for admins, request for everyone else |
| `components/ReleaseCard.tsx` | One release. A missing cover loads when the card comes near the viewport |
| `components/ReleaseCollection.tsx` | Cards in one row or in a grid |

`Not interested` uses `frontend/hooks/useHideWithUndo.ts` and
`frontend/components/ui/NotInterestedButton.tsx`, which Recommended For You uses
as well.

## Targeted verification commands

```bash
cd frontend
node --test --import tsx tests/unit/releaseText.test.ts
node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/releaseCollection.component.test.ts
```

## Update Rule

- When you add files or change behavior here, update this README and the commands above in the same change set.
