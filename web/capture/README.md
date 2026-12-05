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

1. `npm ci` has already built `web/dist`; after source changes rebuild with `prepare()` from `capture.ts`. Call `launchBrowser({ clip: true })` from `browser.ts`. A confirmed hardware WebGL2 adapter is preferred. A missing, masked, software or unrecognized adapter selects the existing SwiftShader launch. Do not add flags forcing a renderer. Other capture and render checks still use their original policy.
2. Call `servePage` with `replay: true`, `board: "3d"`, `tilt: false`, the stored recording and the requested viewport (normally 1920×1080). Install the metadata routes before navigation. Wait for `window.__antwar` and its `ready` result (`info`), with bounded waits. In clip mode `ready` waits for the icon textures and mounted SVG masks, including their two paint callbacks, before the first clock advance. New masks settle at their frame clock too; neither operation advances playback. Throw on `checkRenderer(info.rendererString, undefined, browser)` returning an error. Require WebGL2, Babylon, the 3D URL, the quality API and the recording legend. Do not substitute a 2D board or a requested renderer name for the observed one.
3. Reach the clip's starting clock as usual: step the paused page clock by at most 250 ms, calling `frame(false)` to catch up. Draw and wait at that clock until the board is painted. Record its quality tier. Do not apply the helper below to long seek/warmup intervals or the 2D board.
4. For each saved frame, use `stepClipFrame(page, previousClock, targetClock)` from `browser.ts`; on the first frame pass the settled starting clock twice. `targetClock = startClock + Math.round(k * speed * 1000 / fps)`. Use its returned frame in the usual checks: clock, playback time/tick (or last tick after the recording), unchanged tier and 3D URL. The helper keeps every rounded substep and quality sample but normally paints just the last state. No quality thresholds change. Fail on drift or fallback; never retime the video to cover it.
5. Capture the requested rectangle (default: full width above `.d1-lane`, even height), encode JPEG frames at the requested fps with `Mp4Encoder`, and verify H.264, dimensions, frame count and the 12 MiB clip limit with `decodeVideo` and file size. Preserve the last PNG. Keep `provenance(browser)`, the actual `info.rendererString`, `rendererName`, WebGL2, board, tier, clock/ticks, input digests and output checks with the clip. `SwiftShader` means **software**, even on a Mac with a GPU.

### Minimal public-replay driver

From the checkout root, download the recording and its metadata. `--compressed` decodes HTTP compression so `recording.bin` contains packed replay messages, not a gzip archive. Use a public match ID returned by `/matches`.

```sh
export MATCH_ID=2026-11-30T00-52-49-297Z-263476891432469
mkdir -p out/clip
curl --fail --compressed "https://antwars.ai/replays/$MATCH_ID" -o out/clip/recording.bin
curl --fail --compressed "https://antwars.ai/matches/$MATCH_ID" -o out/clip/match.json
curl --fail --compressed "https://antwars.ai/watch/ratings/$MATCH_ID" -o out/clip/ratings.json
shasum -a 256 out/clip/{recording.bin,match.json,ratings.json}
```

Save the following as `out/clip/driver.mts` and run `node --import ./src/ts-resolve.mjs out/clip/driver.mts` from the checkout root. It renders a short sample at the beginning; choose the requested clock window for a production clip. The large recording is served on the page's own origin (`localhost:4718`), not copied through Playwright's route response. Only the replay route continues to the loopback server.

```ts
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { checkRenderer, launchBrowser, servePage, stepClipFrame } from '../../web/capture/browser.ts';
import { provenance } from '../../web/capture/capture.ts';
import { decodeVideo, Mp4Encoder } from '../../web/capture/ffmpeg.ts';
import { unpackMessages, TICK_MS } from '../../src/live/snapshot.ts';
import { decodeMessage } from '../../src/live/format.ts';
import { RENDER_DELAY_MS } from '../../web/src/buffer.ts';

const id = process.env.MATCH_ID!, origin = 'http://localhost:4718';
const rec = readFileSync('out/clip/recording.bin'), packets = unpackMessages(rec);
const first = decodeMessage(packets[0]).tick, last = decodeMessage(packets.at(-1)!).tick;
const route = `/replays/${encodeURIComponent(id)}`;
const server = createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== route) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': rec.length }).end(rec);
});
await new Promise<void>((ok, fail) => server.once('error', fail).listen(4718, '127.0.0.1', ok));
try {
  const browser = await launchBrowser({ clip: true });
  try {
    const { page, url, errors } = await servePage(browser, { recording: '', replay: true, board: '3d', tilt: false,
      width: 1920, height: 1080, stored: { id, bytes: rec, lastTick: last } });
    await page.context().route(origin + route, r => r.continue());
    for (const [path, file] of [[`/matches/${id}`, 'match'], [`/watch/ratings/${id}`, 'ratings']]) {
      await page.context().route(origin + path, r => r.fulfill({ contentType: 'application/json', body: readFileSync(`out/clip/${file}.json`) }));
    }
    const u = new URL(url); u.searchParams.set('replay', id); await page.goto(u.href);
    await page.waitForFunction(() => !!window.__antwar, null, { timeout: 60000 });
    const info = await Promise.race([page.evaluate(() => window.__antwar.ready), new Promise<never>((_, fail) =>
      setTimeout(() => fail(new Error('3D board not ready')), 60000).unref())]);
    const refusal = checkRenderer(info.rendererString, undefined, browser); if (refusal) throw refusal;
    assert(info.webgl2 && info.rendererName.startsWith('babylon'));
    console.log(provenance(browser), info.rendererString);
    const start = RENDER_DELAY_MS + 1000, fps = 30, speed = 4, frames = 4;
    let r = await page.evaluate(() => window.__antwar.frame(false));
    for (let n = 0; r.clockMs < start; n++) {
      assert(n < 100, 'sample start unreachable'); await page.clock.runFor(Math.min(250, start - r.clockMs));
      r = await page.evaluate(() => window.__antwar.frame(false));
    }
    assert.equal(r.clockMs, start);
    await page.evaluate(() => window.__antwar.frame()); await page.waitForTimeout(1000);
    await page.evaluate(() => window.__antwar.frame());
    const height = await page.locator('.d1-lane').evaluate(el => Math.floor(el.getBoundingClientRect().top / 2) * 2);
    const tier = () => page.evaluate(() => window.__antwar.quality().tier), initialTier = await tier();
    const file = 'out/clip/sample.mp4', encoder = new Mp4Encoder(file, fps, 4000000);
    try {
      let prev = start;
      for (let k = 0; k < frames; k++) {
        const to = start + Math.round(k * speed * 1000 / fps);
        const f = await stepClipFrame(page, prev, to); prev = to;
        const ms = first * TICK_MS + to - RENDER_DELAY_MS;
        assert.equal(f.clockMs, to); assert.equal(f.playbackMs, ms); assert.equal(f.playbackTick, Math.floor(ms / TICK_MS));
        assert.equal(await tier(), initialTier); assert.equal(new URL(page.url()).searchParams.get('board'), '3d');
        assert.match(await page.locator('.d1-legend').innerText(), /recording/i);
        await encoder.write(await page.screenshot({ type: 'jpeg', quality: 95, clip: { x: 0, y: 0, width: 1920, height } }));
      }
    } finally { await encoder.close(); }
    const v = await decodeVideo(file);
    assert.deepEqual([v.codec, v.width, v.height, v.frames], ['h264', 1920, height, frames]);
    assert(statSync(file).size <= 12582912); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
} finally { server.close(); }
```

### Checking the draw optimization

Run `node --import ./src/ts-resolve.mjs test/spectator/clip-capture-compare.ts` for a self-contained check using a committed replay excerpt. It runs two original four-draw passes and one optimized pass on the **same browser and renderer**. Every encoded frame comes from the unmodified page. For verification only, each frame also gets:

- A board PNG with the HTML/SVG overlay hidden without reflow. Both the Babylon board and its Pixi game markers remain. A changed pixel must be at a coordinate that varied between the two controls somewhere in that run; no count allowance.
- A snapshot of the unhidden overlay DOM. Text, SVG ring dash values, visibility, bounds and form state must match both controls exactly. Generated mask IDs are compared by the definitions they reference, not by their allocation numbers. Overlay compositing pixels are not compared.

The diagnostic writes its comparison evidence and, on success, a decoded-and-checked MP4 under `out/clip-compare/`.

### Checking late replay reconstruction

Run `node --import ./src/ts-resolve.mjs test/spectator/replay-walk-digest.ts` with Node 24 for an opt-in check against the original replay output. It downloads the public match used above, verifies its SHA-256, then walks playback in steps of at most 250 ms. At every sample it hashes the clock, ant count, IDs, drawn positions, facing, walk frames and the complete trail array. The cumulative digests must match the pinned values at ticks 2,000 and 9738. The last step stops at the exact tick rather than stepping past it. This checks playback state, not browser pixels or rendering time.
