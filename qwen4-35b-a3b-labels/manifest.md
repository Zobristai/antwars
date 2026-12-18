# Render evidence: Qwen4 35B A3B house board labels (PR #291)

- **Build:** head 3e6de7d8ce40f218c39825d5bf70f121c7419e44 (`3e6de7d` in file names), built with `npm run build:web`. The checkout was clean at that commit.
- **Page:** the Leaderboard (`/?page=leaderboard`), Model Index 1v1 table, at 1280, 390 and 320 px, at 16 px and 32 px browser text, in Roboto and Liberation Sans.
- **Data:** the render check's recorded snapshot (public antwars.ai answers of 2026-11-18T09:51:28Z), served offline. The leaderboard answer is overridden by `qwen4-35b-a3b-leaderboard-fixture.json`, which is that recorded answer with four **synthetic** rows inserted: `antwars/qwen4-35b-a3b-minimal`, `-low`, `-medium` and `-high`, at their own level on the standard tier. Their ratings, records and form are invented, because no Qwen4 35B A3B match has been played. The fixture is evidence only and is not part of the pull request. The page clock is pinned at the snapshot time.
- **Comparison rows:** the four Gemini 4 Hydrogen rows (one model at four levels) and Gemini 4 Argon (a Standard-tier row), on the same page in the same render.

## What the head shows

Each synthetic row reads **Qwen4 35B A3B** with its level badge (MINIMAL, LOW, MEDIUM or HIGH) and no Fast badge. It is laid out like the comparison rows at every width: one table row at 1280 px, and a stacked card at 390 and 320 px.

Across 12 renders (2 typefaces × 3 widths × 2 text sizes), 48 Qwen4 35B A3B rows were checked:
- the model name is on one line and nothing is cut;
- every row shows its level badge and none shows Fast;
- there were no page errors, and every request was answered by the snapshot or the fixture.

At 320 px with 32 px text, the level badge sits under the name, as it does for the existing rows. At that size "Gemini 4 Hydrogen" itself wraps onto two lines.

## The repository's render check

`npm run render-check -- --surface leaderboard --fixtures qwen4-35b-a3b-leaderboard-fixture.json` passed on this build: 0 new failures, 0 invalid, 20 held (findings already on main). See `render-check/report.md`, `render-check/report.json` and `render-check/renders/`. Those renders show the page as it opens. The Qwen4 35B A3B rows sit lower down, so they are shown by the crops below.

## Files

- `<typeface>/leaderboard-3e6de7d-<width>-<text>px-full.png`: the whole page.
- `<typeface>/leaderboard-3e6de7d-<width>-<text>px-qwen4-35b-a3b-<n>.png`: each Qwen4 35B A3B row (0 high, 3 medium, 5 low, 7 minimal).
- `<typeface>/leaderboard-3e6de7d-<width>-<text>px-compare-<n>.png`: each comparison row (1, 2, 6 and 8 Gemini 4 Hydrogen high, medium, xhigh and low; 4 Gemini 4 Argon).
- `rows.json`: every captured row's text and its name-line and cut checks, for each render.
- `shots.ts`: the capture script. It uses the render check's own server, fonts and viewports; Chrome is chrome-headless-shell build 1254.
