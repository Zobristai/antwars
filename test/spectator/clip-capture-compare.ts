/** Same-machine A/B on the shipped 3D replay, not an assertion about pixels across GPUs.
 * Build first. Run: node --import ./src/ts-resolve.mjs test/spectator/clip-capture-compare.ts
 * Uses only the committed public replay excerpt and writes under ignored out/.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Browser } from "playwright-core";
import { checkRenderer, chromiumLaunch, launchBrowser, OUT_DIR, REPO_ROOT, servePage, stepClipFrame } from "../../web/capture/browser.ts";
import { Mp4Encoder, decodeVideo } from "../../web/capture/ffmpeg.ts";
import { readFixtures } from "../../web/render-check/serve.ts";
import type { Antwar3dApi } from "../../web/src/board3d/main3d.ts";
import { RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";

const { PNG } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle") as { PNG: { sync: { read(b: Buffer): { width: number; height: number; data: Buffer } } } };
const id = "2026-11-17T08-55-08-583Z-151632020035470", firstTick = 6000, lastTick = 6110;
const fps = 30, speed = 4, frames = 33, start = 1250, width = 1920, height = 1080;
const out = join(OUT_DIR, "clip-compare");
async function open(browser: Browser, bytes: Buffer) {
  const { page, url, errors } = await servePage(browser, { recording: "", board: "3d", replay: true, stored: { bytes, id, lastTick }, width, height, tilt: false });
  await page.route(`**/watch/ratings/${id}`, r => r.fulfill({ json: { ratings: [] } }));
  const u = new URL(url); u.searchParams.set("replay", id);
  await page.goto(u.href);
  await page.waitForFunction(() => !!window.__antwar, null, { timeout: 60_000 });
  const info = await page.evaluate(() => window.__antwar.ready);
  assert(info.webgl2 && info.rendererName.startsWith("babylon"));
  assert.equal(checkRenderer(info.rendererString, undefined, browser), null);
  let r = await page.evaluate(() => window.__antwar.frame(false));
  for (let i = 0; r.clockMs < start && i < 30; i++) {
    await page.clock.runFor(Math.min(250, start - r.clockMs));
    r = await page.evaluate(() => window.__antwar.frame(false));
  }
  assert.equal(r.clockMs, start);
  await page.evaluate(() => document.fonts.ready);
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => window.__antwar.frame());
    await page.waitForTimeout(500);
  }
  const crop = { x: 0, y: 0, width, height: await page.locator(".d1-lane").evaluate(el => Math.floor(el.getBoundingClientRect().top / 2) * 2) };
  const state = () => page.evaluate(() => ({ quality: (window.__antwar as Antwar3dApi).quality(), board: new URL(location.href).searchParams.get("board"), legend: document.querySelector(".d1-legend")?.textContent }));
  // Each full 3D draw on this capture page finishes with one single-pixel GPU sync.
  const readbacks = await page.evaluateHandle(() => {
    const count = { n: 0 };
    const gl = document.querySelector("canvas")!.getContext("webgl2")!;
    gl.readPixels = new Proxy(gl.readPixels, { apply(target, receiver, args) {
      if (args[2] === 1 && args[3] === 1) count.n++;
      return Reflect.apply(target, receiver, args);
    } });
    return count;
  });
  return { page, crop, info, state, errors, count: () => readbacks.evaluate(x => x.n) };
}
/** Only coordinates that varied between the two controls in this run can vary in an optimized frame. */
export function compareSavedFrames(dir: string, count: number) {
  let size: { width: number; height: number } | undefined;
  const pixels = (mode: string, k: number) => {
    const image = PNG.sync.read(readFileSync(join(dir, `${mode}-${k}.png`)));
    size ??= { width: image.width, height: image.height };
    assert(image.width === size.width && image.height === size.height, `frame ${k}: ${mode} crop changed`);
    return image.data;
  };
  const diffs = (a: Buffer, b: Buffer) => {
    assert.equal(b.length, a.length);
    const different: number[] = [];
    for (let i = 0; i < a.length; i += 4) if (a.readUInt32LE(i) !== b.readUInt32LE(i)) different.push(i / 4);
    return different;
  };
  const controlRegion = new Set<number>(), hashes = new Set<string>();
  const results = Array.from({ length: count }, (_, k) => {
    const base = pixels("before", k), after = pixels("after", k);
    const control = diffs(base, pixels("control", k));
    for (const pixel of control) controlRegion.add(pixel);
    hashes.add(createHash("sha256").update(after).digest("hex"));
    return { k, control: control.length, after: diffs(base, after) };
  });
  assert(size, "no frames to compare");
  const cropWidth = size.width;
  const summary = {
    controlCoordinates: controlRegion.size, distinct: hashes.size,
    frames: results.map(({ k, control, after }) => ({ k, control, after: after.length,
      outsideControl: after.filter(p => !controlRegion.has(p)).map(p => [p % cropWidth, Math.floor(p / cropWidth)]) })),
  };
  console.log(JSON.stringify(summary));
  for (const f of summary.frames) assert(f.outsideControl.length === 0,
    `frame ${f.k}: differing pixels outside control coordinates: ${JSON.stringify(f.outsideControl)}`);
  assert(hashes.size > 1, "no motion in the clip");
  return summary;
}

async function main() {
  const bytes = (await readFixtures([join(REPO_ROOT, "web/render-check/fixtures.json")]))[`/replays/${id}`]!.bytes!;
  mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, "comparison-"));
  const browser = await launchBrowser({ clip: true });
  try {
    // Separate fresh contexts on one browser/backend. Save every cropped frame of each pass.
    const times = { before: [] as number[], control: [] as number[], after: [] as number[] };
    const jpegs: Buffer[] = [];
    let renderer = "", cropHeight = 0;
    for (const mode of ["before", "control", "after"] as const) {
      const c = await open(browser, bytes);
      if (mode === "before") { renderer = c.info.rendererString; cropHeight = c.crop.height; }
      assert.equal(c.info.rendererString, renderer); assert.equal(c.crop.height, cropHeight);
      console.log(JSON.stringify({ mode, renderer, browser: browser.version(), flags: chromiumLaunch(browser).flags, crop: c.crop }));
      let from = start;
      for (let k = 0; k < frames; k++) {
        const to = start + Math.round(k * speed * 1000 / fps), d = to - from, n = Math.max(1, Math.ceil(d / 34));
        const draws = await c.count(), t0 = performance.now();
        let r;
        if (mode === "after") r = await stepClipFrame(c.page, from, to);
        else {
          let pos = from;
          for (let j = 1; j <= n; j++) {
            const mid = from + Math.round(j * d / n);
            if (mid > pos) await c.page.clock.runFor(mid - pos);
            pos = mid;
            r = await c.page.evaluate(() => window.__antwar.frame());
          }
        }
        const jpeg = await c.page.screenshot({ type: "jpeg", quality: 95, clip: c.crop });
        times[mode].push((performance.now() - t0) / 1000);
        const observedDraws = await c.count() - draws;
        const state = await c.state();
        assert.equal(observedDraws, mode === "after" ? 1 : n);
        assert.equal(r!.clockMs, to);
        assert.equal(r!.playbackMs, to - RENDER_DELAY_MS + firstTick * TICK_MS);
        assert.equal(r!.playbackTick, Math.floor(r!.playbackMs / TICK_MS));
        assert.equal(state.quality.tier, 0); assert.equal(state.board, "3d"); assert.match(state.legend!, /recording/i);
        const png = await c.page.screenshot({ type: "png", clip: c.crop });
        assert(png.length > 400_000, "board should be settled and painted");
        console.log(JSON.stringify({ k, mode, draws: observedDraws, clock: r!.clockMs, tick: r!.playbackTick, tier: state.quality.tier, seconds: times[mode].at(-1) }));
        writeFileSync(join(dir, `${mode}-${k}.png`), png);
        if (mode === "after") jpegs.push(jpeg);
        from = to;
      }
      assert.deepEqual(c.errors, []); await c.page.context().close();
    }
    compareSavedFrames(dir, frames);
    const file = join(dir, "clip.mp4"), encoder = new Mp4Encoder(file, fps, 4_000_000);
    for (const jpeg of jpegs) await encoder.write(jpeg);
    await encoder.close();
    const dec = await decodeVideo(file);
    assert.equal(dec.codec, "h264"); assert.equal(dec.frames, frames); assert.equal(dec.width, width); assert.equal(dec.height, cropHeight); assert(statSync(file).size <= 12_582_912);
    console.log(JSON.stringify({ file, frames, secondsPerSavedFrame: times }));
  } finally { await browser.close(); }
}
if (import.meta.main) await main();
