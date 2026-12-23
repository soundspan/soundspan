# listening-preferences

Optional artist and genre choices for the signed-in listener. The page is
`/listening-preferences`. Home shows a prompt card while the setup is pending,
and `Settings -> Account` links to the page. Data comes from
`/api/listening-preferences` through `frontend/lib/api/listeningPreferences.ts`.

The unsaved draft lives in the query cache under the listener's id. It survives
navigation and failed saves. Sign-in and sign-out clear the cache.

## Directory Contents

| Path | Role |
| --- | --- |
| `tasteDraft.ts` | Pure draft rules: toggling, limits, request mapping, rejected picks and the count summary |
| `hooks/useListeningPreferences.ts` | Saved choices, the per-account draft, and the save, skip and reset actions with cache invalidation |
| `hooks/useListeningOptions.ts` | Delayed search text and paged artist or genre options |
| `components/ListeningPreferencesView.tsx` | Page body, search field and empty-library notice |
| `components/TasteChoiceChips.tsx` | Removable picks with a live count |
| `components/TasteOptionSection.tsx` | Toggle buttons, paging and retry for one kind of choice |
| `components/TastePreview.tsx` | Playable sample of the unsaved picks |
| `components/TasteActions.tsx` | Save, skip and reset |
| `components/TastePromptCard.tsx` | Home prompt |

## Targeted verification commands

```bash
cd frontend
node --test --import tsx tests/unit/tasteDraft.test.ts tests/unit/apiListeningPreferences.test.ts
node --test --experimental-test-module-mocks --import tsx --import ./tests/componentTestEnv.ts tests/component/listeningPreferences.component.test.ts tests/component/homePage.component.test.ts
```

## Update Rule

- When you add files or change behavior here, update this README and the commands above in the same change set.
