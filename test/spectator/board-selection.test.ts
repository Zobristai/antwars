/** Quality sampling, capture and entrypoint contracts of the page's one board. Starting it: web/src/board3d/view.test.ts. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { captureQuery } from "../../web/capture/browser.ts";
import { QualityController, TIERS, WINDOW } from "../../web/src/board3d/quality.ts";
import { createQualitySampler } from "../../web/src/board3d/main3d.ts";

describe("catch-up quality sampling", () => {
  it("excludes a replay seek through landing, then steps down only for slow drawing", () => {
    const q = new QualityController(0);
    const times: number[] = [];
    const sample = createQualitySampler({ frame: t => { times.push(t); return q.frame(t); } });
    const playing = { seeking: false, landed: false };
    let now = 0;
    sample(now, false, playing);
    sample(now += 40, false, playing);

    for (let i = 0; i < 2 * WINDOW; i++) sample(now += 50, false, { seeking: true, landed: false });
    sample(now += 250, false, { seeking: false, landed: true });
    expect(q.tier).toBe(0);
    expect(q.filling).toBe(1);
    sample(now += 40, false, playing);
    expect(times).toEqual([0, 40, 80]);

    for (let i = 3; i <= 2 * WINDOW; i++) {
      expect(sample(now += 40, false, playing)).toBe(i === 2 * WINDOW ? "step" : "hold");
    }
    expect(q.tier).toBe(1);
  });

  it("excludes reconnect catch-up intervals without carrying their cost into the next frame", () => {
    const q = new QualityController(0), sample = createQualitySampler(q);
    let now = 0;
    expect(sample(now, false)).toBe('hold');
    for (let i = 0; i < WINDOW; i++) {
      now += 1000;
      expect(sample(now, true)).toBe('hold');
      expect(q.filling).toBe(i);
      now += 16;
      expect(sample(now, false)).toBe('hold');
    }
    expect(q.lastMedian).toBe(16);
    expect(q.tier).toBe(0);
  });

  it("preserves ordinary slow samples across reconnects and still lowers the quality on a slow device", () => {
    const q = new QualityController(0), sample = createQualitySampler(q);
    let now = 0;
    sample(now, false);
    for (let i = 1; i <= WINDOW; i++) {
      if (i % 10 === 0) { now += 1000; expect(sample(now, true)).toBe('hold'); }
      now += 429;
      expect(sample(now, false)).toBe(i === WINDOW ? 'step' : 'hold');
    }
    expect(q.lastMedian).toBe(429);
  });

  it("preserves consecutive slow-window thresholds, including on an ended page outside catch-up", () => {
    const q = new QualityController(0), sample = createQualitySampler(q);
    let now = 0;
    sample(now, false);
    for (let i = 1; i <= WINDOW * 2; i++) {
      if (i === WINDOW + 1) { now += 5000; sample(now, true); }
      now += 40;
      expect(sample(now, false)).toBe(i === WINDOW * 2 ? 'step' : 'hold');
    }
    expect(q.tier).toBe(1);
  });

  it("uses real intervals unchanged outside reconnects and seeks", () => {
    const direct = new QualityController(TIERS.length - 1);
    const sampled = new QualityController(TIERS.length - 1), sample = createQualitySampler(sampled);
    for (let i = 0; i <= WINDOW * 2; i++) expect(sample(5000 + i * 60, false)).toBe(direct.frame(5000 + i * 60));
    expect(sampled.lastMedian).toBe(direct.lastMedian);
  });
});

describe("capture renderer selection", () => {
  it("opens the default 3D board for a recording and a replay, naming no board", () => {
    expect([...captureQuery({ recording: "fixture" })]).toEqual([["recording", "fixture"], ["capture", "1"]]);
    const replay = captureQuery({ recording: "ignored", replay: true });
    expect([...replay]).toEqual([["replay", ""], ["capture", "1"]]);
  });
});

describe("entrypoint wiring", () => {
  it("the board and the page without one share prepared live intake, recorded intake and presentation helpers", () => {
    for (const path of ["../../web/src/main.ts", "../../web/src/board3d/main3d.ts"]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      expect(source).toMatch(/import \{[^}]*\bopenSource\b[^}]*\} from "\.\.?\/source\.ts"/);
      expect(source).toMatch(/const input = await openSource\(params, clock, document,/);
      expect(source).toContain("const intake = frames.take(input, realMs, playback)");
      expect(source).toContain("playback = intake.playback");
      expect(source).toContain("new Playback({ live: !input.recorded })");
      expect(source).toContain("const now = input.now(realMs)");
      expect(source).not.toMatch(/loadRecording\(|REPLAY_PATH/);
      expect(source).toContain("modeCopy(mode, board.agents.length, ended, location.pathname, input.storedId, board.setup.rated, input.delaySeconds)");
      expect(source).toContain("excerptEnded(frame.tick, input.lastTick)");
    }
    const intake = readFileSync(new URL("../../web/src/replay-frame.ts", import.meta.url), "utf8");
    expect(intake).toContain("const arrivals = input.take(realMs)");
    expect(intake).toContain("for (const arrival of arrivals) {");
    expect(intake).toMatch(/if \(arrival.kind === "prepared"\) \{\s*playback.pushPrepared\(arrival.prepared, arrival.at\)/);
    expect(intake).toContain("else playback.push(arrival.m, arrival.at,");
    // The stills tap a mark on its label where one is drawn (a label tap opens the mark, never the ant beneath): the board exposes the drawn labels.
    expect(readFileSync(new URL("../../web/src/board3d/main3d.ts", import.meta.url), "utf8")).toContain("markLabels: () => (words.layer.visible ? words.drawnLabels() : [])");
  });

  // Regression caught in the baseline-4498ec4 stills: without WebGL the page showed its message and nothing
  // else worked. The page now reads its source and mounts the HUD with the message in its window, and the stills' WebGL-off
  // pass requires the deck's first colony card shown, its heading whole and clear on the screen.
  it("without WebGL the rest of the page works: the message's starter mounts the HUD with the message, and the stills pass requires the colony card", () => {
    const main = readFileSync(new URL("../../web/src/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/show: \(\) => \{[^}]*startWithoutBoard\(showNeedsWebGL\(document\)\)/);
    expect(main).toMatch(/async function startWithoutBoard\([^)]*\)[\s\S]*new Overlays\(document\.body[\s\S]*overlays\.update\(frame\)[\s\S]*overlays\.mountHud\(\{ deck: false, replay: controls\?\.el \?\? null, teamView: null, waiting: message \}\)/);
    const stills = readFileSync(new URL("../../web/capture/stills.ts", import.meta.url), "utf8");
    expect(stills).toContain(`page.waitForSelector("#d1-team-0"`);
    expect(stills).toContain("the colony card is not shown");
  });

  it("a lost context, a throw and a slow 3D board each take their own path, and none of them another board", () => {
    const main = readFileSync(new URL("../../web/src/main.ts", import.meta.url), "utf8");
    const three = readFileSync(new URL("../../web/src/board3d/main3d.ts", import.meta.url), "utf8");
    expect(three).toContain("engine.onContextLostObservable.add(() => giveUp(client.contextLost,");
    expect(three).toContain("addEventListener(\"webglcontextlost\", () => giveUp(client.contextLost,");
    // Watched before the source is awaited: a context lost while the match loads is not a blank board for good.
    expect(three.indexOf("engine.onContextLostObservable.add(")).toBeLessThan(three.indexOf("await openSource("));
    // Told a match known already before there is a context to lose.
    expect(three.indexOf("client.matchKnown(known)")).toBeGreaterThan(-1);
    expect(three.indexOf("client.matchKnown(known)")).toBeLessThan(three.indexOf("new Engine("));
    expect(three.slice(three.indexOf("export async function start3d("), three.indexOf("client.matchKnown(known)"))).not.toContain("await");
    expect(three).toContain('giveUp(client.failed, "it threw while running")');
    expect(three).toContain("if (gaveUp) return");
    expect(three).toContain('if (sampleQuality(clock.now(), reconnectCatchUp, { seeking, landed: frames.landed }) === "step") applyQuality();');
    expect(three).toContain('!input.recorded && playback.resets > 1 && playback.resets !== qualityResets');
    expect(main).toContain("contextLost, failed: reloadWithoutBoard, matchKnown: id => { shownMatch = id; }, keepMatch: keep => { handOver = keep; }, isRecoveryReload: () => recovering");
  });
});
