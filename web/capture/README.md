# Capture a replay clip on macOS

Use a local checkout of this repository at the revision you want to render. If you don't have one, start with the clone below. Otherwise start at `git rev-parse HEAD` in the checkout.

```sh
git clone https://github.com/Zobristai/antwars.git  # only if needed
cd antwars                                          # directory you cloned
# Check out the requested commit or PR head before installing.
git rev-parse HEAD
git status --short
node --version                                      # v24.x
npm ci
npx playwright-core install chromium
```

`npm ci` builds the spectator client and installs the platform's H.264 encoder. With `HEADLESS_SHELL` unset, clip mode resolves the installed Chromium executable through Playwright and probes ANGLE Metal. No Linux cache path is needed. If using `npx playwright-core install chromium-headless-shell` instead, run `npx playwright-core install --list`, locate `chrome-headless-shell` inside the reported macOS shell installation, and export `HEADLESS_SHELL` as the absolute path to that executable before starting the driver. Do not point it at the cache folder or an `.app` directory. To use an installed ffmpeg instead of the bundled one, set `ANTWAR_FFMPEG` to its executable before importing `web/capture/ffmpeg.ts`.

### Driver

From the checkout, run `node --import ./src/ts-resolve.mjs path/to/driver.ts`. The driver imports the helpers below from this same checkout. Use the recorded-match view of the *public* match, not the live board. Fetch `/replays/<id>`, `/matches/<id>` and `/watch/ratings/<id>` from the public origin; record their digests, serve the recording and metadata to the page and use the match ID in the `replay` parameter. Do not put private filesystem paths in published clip metadata.

1. Call `prepare()` from `capture.ts`, then `launchBrowser({ clip: true })` from `browser.ts`. A confirmed hardware WebGL2 adapter is preferred. A missing, masked, software or unrecognized adapter selects the existing SwiftShader launch. Do not add flags forcing a renderer. Other capture and render checks still use their original policy.
2. Call `servePage` with `replay: true`, `board: "3d"`, `tilt: false`, the stored recording and the requested viewport (normally 1920×1080). Install the metadata routes before navigation. Wait for `window.__antwar` and its `ready` result (`info`), with bounded waits. Throw on `checkRenderer(info.rendererString, undefined, browser)` returning an error. Require WebGL2, Babylon, the 3D URL, the quality API and the recording legend. Do not substitute a 2D board or a requested renderer name for the observed one.
3. Reach the clip's starting clock as usual: step the paused page clock by at most 250 ms, calling `frame(false)` to catch up. Draw and wait at that clock until the board is painted. Record its quality tier. Do not apply the helper below to long seek/warmup intervals or the 2D board.
4. For each saved frame, use `stepClipFrame(page, previousClock, targetClock)` from `browser.ts`; on the first frame pass the settled starting clock twice. `targetClock = startClock + Math.round(k * speed * 1000 / fps)`. Use its returned frame in the usual checks: clock, playback time/tick (or last tick after the recording), unchanged tier and 3D URL. The helper keeps every rounded substep and quality sample but normally paints just the last state. No quality thresholds change. Fail on drift or fallback; never retime the video to cover it.
5. Capture the requested rectangle (default: full width above `.d1-lane`, even height), encode JPEG frames at the requested fps with `Mp4Encoder`, and verify H.264, dimensions, frame count and the 12 MiB clip limit with `decodeVideo` and file size. Preserve the last PNG. Keep `provenance(browser)`, the actual `info.rendererString`, `rendererName`, WebGL2, board, tier, clock/ticks, input digests and output checks with the clip. `SwiftShader` means **software**, even on a Mac with a GPU.

For a self-contained local check using a committed replay excerpt, run `node --import ./src/ts-resolve.mjs test/spectator/clip-capture-compare.ts`. It compares the original four-draw schedule, a repeat control, and the new one-draw schedule on the same browser. A frame fails if even one changed pixel lies outside the coordinates that differed between the two controls on any frame of this run. A larger count elsewhere cannot excuse a new location. It saves cropped frames and, on success, a decoded-and-checked short MP4 under `out/clip-compare/`. This is a diagnostic, not a replacement for checking the requested clip.
