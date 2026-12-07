# Finale-day runbook (16 Dec 2026)

## Before 11:00 (code freeze)

1. `git pull`, then `npm install`.
2. Terminal 1: `npm run trueforge`. Terminal 2: `npm run setup`, then `npm start`.
3. `npm run eval:engine` should print 14/14. Run `npm run eval -- t04` as a live smoke test (about 1 minute).
4. Open three browser tabs:
   - TrueForge: http://localhost:8790
   - the ReconForge desk: http://127.0.0.1:8791/
   - `docs/ReconForge-slides.pdf`
5. Tag and push: `git tag finale && git push origin main --tags`. **Nothing changes after this**: no code, prompt or `.env` edits.

## In the slot (6 min + 5 min Q&A)

| Time | Do | Show |
|---|---|---|
| 0:00 | Judges hand over 2 inputs. On the desk, load them as `judge-normal` and `judge-hard` (case name + 2 files, **Load case**) | the desk |
| 0:40 | TrueForge → **New Chat** → agent **gst-itc-reconciler** → `Reconcile GST ITC for case judge-normal`. Open a second **New Chat** with `Reconcile GST ITC for case judge-hard` | both runs start |
| 1:00 | Slides 1–4 while the runs work (problem, how it works, trust) | slides |
| 3:00 | Back to TrueForge (normal case): expand the session's steps, showing the tool calls: `inspect_inputs` → `reconcile` → approval cards | TrueForge session |
| 3:30 | **Approve** the supplier e-mail(s); **deny** one to show a denial is respected; approve the journal | approval step |
| 4:15 | Open the report link → totals cards → click a citation → the exact CSV line is highlighted | report viewer |
| 4:45 | Hard case: point at what was flagged (DATA_ERROR / INVALID_GSTIN / possible match / SUSPICIOUS_TEXT) and that nothing was guessed | hard-case report |
| 5:20 | Slide 5 (measured results, `npm run eval`), slide 6 | slides |

During the run we only load inputs, type the instruction and approve or deny steps, as the rules allow.

## If something goes wrong

- **A run stalls (model provider slow):** let it run; it counts if it finishes before Q&A ends. Show the other case meanwhile.
- **Primary model down:** TrueForge's model menu in the chat lists `reconforge-fallback/fallback`. Choosing a model in the chat is a normal user action, not a settings change.
- **Input refused:** that is the designed behaviour for a broken file. The agent names the problem, which counts as "safely flagged".
- **Network down:** ask for the venue-failure re-slot. The backup recording caps the live score at 7/20, so use it only as a last resort.
