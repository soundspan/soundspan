# history

The private `/my-history` page: recent plays, listening statistics and the
year in review. Data comes from `/api/plays` and `/api/plays/statistics` through
`frontend/lib/api/plays.ts`. The address carries the view (`view=statistics` or
`view=year`) and the year (`year=2025`).

## Directory Contents

| Path                                 | Role                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `historyRoute.ts`                    | Pure address parsing and building, and the list of years to offer                         |
| `playedTracks.ts`                    | Pure mapping from played tracks to player tracks, queues and highlights                   |
| `statisticsViewModel.ts`             | Pure labels, chart data and bar lengths                                                   |
| `hooks/usePlayHistory.ts`            | Reads of recent plays and statistics, and the history clear used by Settings              |
| `hooks/useGroupListening.ts`         | Blocks list playback while a Listen Together group is active, pending or loading          |
| `components/MyHistoryView.tsx`       | Page frame and view switch                                                                |
| `components/RecentPlaysView.tsx`     | Latest plays. Removed tracks stay listed without a play action                            |
| `components/StatisticsView.tsx`      | Statistics for a rolling period, with library coverage                                    |
| `components/YearInReviewView.tsx`    | One calendar year as lists, with `Play highlights`                                        |
| `components/StatisticsSections.tsx`  | Panels that both statistics views share                                                   |
| `components/RankedLists.tsx`         | Ranked recordings, artists and albums                                                     |
| `components/PlaysChart.tsx`          | Column and bar charts in one color with direct labels and a text table                    |
| `components/HistoryStates.tsx`       | Loading and error states                                                                  |

## Rules

- Statistics count plays. Never derive listening time from track durations.
- The page is private. Add no share action, public link or presence signal.
  Never send a ranking or the history around a clicked song to a Listen
  Together group.
- Every key sits under `queryKeys.playHistoryAll()`. Clearing history cancels
  running reads and resets that prefix, so no cached view shows a deleted play.

## Targeted verification commands

```bash
cd frontend
node --test --import tsx tests/unit/historyViewModels.test.ts tests/unit/playbackHistoryConfig.test.ts
node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/myHistory.component.test.ts tests/component/historyClearRequest.component.test.ts tests/component/playbackHistorySection.component.test.ts
npm run typecheck
```
