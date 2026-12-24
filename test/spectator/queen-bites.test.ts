/**
 * Bite cues at a queen fight (stream version 32), from the scripted redesign match queen-hp.test.ts
 * reads without its records: the simulation names each queen's biters and the ant she bites; the stream carries them;
 * playback holds them per message (Frame.queenPulse); her disc is held lit and her bar shows the HP lost this second;
 * her biters take the bite pose aimed at her ring; brackets, a name tab and a count stack are placed clear of each other.
 */
import { BitmapText, Container, Graphics, RenderTexture, type Particle, type Renderer } from "pixi.js";
import { describe, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { decodeMessage, encodeMessage, streamQueens, withoutQueenBites, type StreamEvent, type StreamMark, type StreamMessage } from "../../src/live/format.ts";
import { SpectatorState } from "../../src/live/model.ts";
import { colonyNamesOf } from "../../src/sim/colonyNames.ts";
import { SOLDIER_HATCH_TIMING, TERRAIN_RULES, damagePerTick, type SimConfig } from "../../src/sim/config.ts";
import type { SimEvent } from "../../src/sim/types.ts";
import { Frame, Playback, RENDER_DELAY_MS, type QueenPulse } from "../../web/src/buffer.ts";
import { Bites } from "../../web/src/bite.ts";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";
import { colonyTint } from "../../web/src/colony-palette.ts";
import { EMBLEM_BAR, QUEEN_CHIP, QUEEN_EMBLEM, QUEEN_LIT, emblemState, mixColour } from "../../web/src/effects.ts";
import { BoardMarkers3D, MARKER_FRAMES, MarkerSpecs3D, markerParticles } from "../../web/src/board3d/markers3d.ts";
import { QueenBiteCues, CUE_BRACKETS, bracketBox, cueName, emblemRect, layoutCues, stackSpots } from "../../web/src/queen-bites.ts";
import { AIR_ROUTE, Placer, Words, markerRect, placeBadges, overlaps } from "../../web/src/words.ts";
import { boardQueenHp } from "../../web/src/variant.ts";
import { playRedesign } from "./redesign-recording.ts";

vi.setConfig({ testTimeout: 60_000 });

type SimBites = Extract<SimEvent, { type: "queen_bites" }>;
const simBites = new Map<number, SimBites[]>();
const checks = { drops: 0, targets: 0, sighted: 0 };
let config: SimConfig | undefined;
const queenHp = new Map<string, number>();
const messages = playRedesign({ seed: 6065, agents: 9, ticks: 4000,
  sceneSettings: { terrain: TERRAIN_RULES, hatchTiming: SOLDIER_HATCH_TIMING },
  observe: (out, before) => {
    config ??= out.state.config;
    const c = out.state.config, worker = damagePerTick(c);
    const soldier = c.castes === undefined ? worker : Math.trunc((worker * c.castes.soldierDamagePermille) / 1000);
    const flyer = c.flyers === undefined ? worker : Math.trunc(c.flyers.damagePerSecond / c.ticksPerSecond);
    const hit = (id: number) => { const a = before.get(id)!; return a.flyer ? flyer : a.soldier ? soldier : worker; };
    const bites = out.events.filter((e): e is SimBites => e.type === "queen_bites");
    if (bites.length > 0) simBites.set(out.state.tick, bites);
    const dead = new Set(out.events.flatMap((e) => (e.type === "death" ? [e.antId] : [])));
    for (const e of out.events) {
      // Every HP drop is exactly the bites of the ants it names (no regeneration while an enemy is near).
      if (e.type === "queen_hp") {
        const key = `${e.colony}:${e.queenId}`, was = queenHp.get(key) ?? c.queenHp!.hp;
        queenHp.set(key, e.hp);
        if (e.hp >= was) continue;
        const record = bites.find((b) => b.colony === e.colony && b.queenId === e.queenId)!;
        expect(record.biters.length).toBeGreaterThan(0);
        expect(was - e.hp).toBe(Math.min(was, record.biters.reduce((sum, id) => sum + hit(id), 0)));
        checks.drops++;
      }
    }
    for (const b of bites) {
      expect([...b.biters]).toEqual([...b.biters].sort((x, y) => x - y));
      expect(new Set(b.biters).size).toBe(b.biters.length);
      expect(b.biters.length > 0 || b.targetId !== null).toBe(true);
      // The ant she bites lost at least her bite this tick, or died.
      if (b.targetId !== null) {
        const after = out.state.ants.find((a) => a.id === b.targetId);
        const perTick = "damagePerSecond" in c.queenHp! ? Math.trunc(c.queenHp!.damagePerSecond / c.ticksPerSecond) : c.queenHp!.biteDamage;
        expect(dead.has(b.targetId) || before.get(b.targetId)!.hp - after!.hp >= perTick).toBe(true);
        checks.targets++;
      }
    }
    // Never shown to agents.
    for (const a of out.state.agents) if (a.pendingEvents.some((e) => (e as { type: string }).type === "queen_bites")) checks.sighted++;
  } });
const recorded = new Map(messages.filter((m) => m.full === null).map((m) => [m.tick, m.events.filter((e): e is Extract<StreamEvent, { kind: "queenBites" }> => e.kind === "queenBites")]));
const biteTicks = [...simBites.keys()];

function frameAt(targetMs: number, source: readonly StreamMessage[] = messages): Frame {
  const p = new Playback();
  for (const m of source) p.push(m, m.tick * TICK_MS);
  const f = new Frame();
  expect(p.sample(targetMs + RENDER_DELAY_MS, f)).toBe(true);
  return f;
}

/** The bar lines (1.5 thick, 112 px long at scale 1) drawn on one queen's health bar, in drawing order, by their ends. */
const barLines = (drawn: readonly { x: number; y: number; scaleX: number; scaleY: number; tint: number }[], x: number, y: number) =>
  drawn.filter((p) => p.scaleY === 1.5 && Math.abs(p.y - y) < 1e-6 && Math.abs(p.x - x) <= EMBLEM_BAR.w / 2)
    .map((p) => ({ x0: p.x - 56 * p.scaleX, x1: p.x + 56 * p.scaleX, tint: p.tint }));

describe("the simulation's queen bites", () => {
  it("name each queen's biters and the ant she bites, matching her HP and the ant's, and are never shown to agents", () => {
    expect(biteTicks.length).toBeGreaterThan(5);
    expect(checks.drops).toBeGreaterThan(5);
    expect(checks.targets).toBeGreaterThan(5);
    expect(checks.sighted).toBe(0);
  });

  it("reach the stream unchanged, in the message of the tick they happened on", () => {
    for (const [tick, bites] of simBites) {
      expect(recorded.get(tick)).toEqual(bites.map((b) => ({ kind: "queenBites", colony: b.colony, queenId: b.queenId, biters: [...b.biters], targetId: b.targetId })));
      expect(encodeMessage(messages.find((m) => m.tick === tick)!)[2]).toBe(32);
    }
    for (const [tick, bites] of recorded) if (!simBites.has(tick)) expect(bites).toEqual([]);
  });
});

describe("queen bite cues in playback", () => {
  const tick = biteTicks.find((t) => simBites.get(t)!.some((b) => b.biters.length > 1 && b.targetId !== null))!;
  const record = simBites.get(tick)!.find((b) => b.biters.length > 1 && b.targetId !== null)!;
  const f = frameAt(tick * TICK_MS + 40);

  it("hold each message's biters alive in it and the ant she bites, with its colony", () => {
    expect(f.tick).toBe(tick);
    const pulse = f.queenPulse.find((p) => p.colony === record.colony && p.queenId === record.queenId)!;
    const alive = new Set(Array.from(f.id.subarray(0, f.count)));
    expect(pulse.biters).toEqual(record.biters.filter((id) => alive.has(id)));
    const counts = Array.from({ length: f.board!.setup.queens.length }, () => 0);
    for (const id of pulse.biters) counts[f.colony[Array.from(f.id.subarray(0, f.count)).indexOf(id)]!]++;
    expect(pulse.counts).toEqual(counts);
    expect(pulse.target?.id).toBe(record.targetId);
    expect(pulse.target?.colony).not.toBe(record.colony);
    // Each record lasts its message: the next message's frame holds the next record.
    const next = frameAt((tick + 1) * TICK_MS + 40);
    const later = simBites.get(tick + 1)?.find((b) => b.colony === record.colony && b.queenId === record.queenId);
    expect(next.queenPulse.find((p) => p.colony === record.colony && p.queenId === record.queenId)?.target?.id ?? null).toBe(later?.targetId ?? null);
  });

  it("hold her disc lit instead of flashing, and chip her bar by the HP lost since the last whole second", () => {
    const queen = f.board!.queens!.find((q) => q.colony === record.colony && q.id === record.queenId)!;
    const state = emblemState(queen, f)!;
    expect(state.lit).toBe(true);
    expect(state.flash).toBe(0);
    const pulse = f.queenPulse.find((p) => p.colony === record.colony && p.queenId === record.queenId)!;
    expect(state.chip).toBeCloseTo(Math.min(1 - state.bar!, pulse.chip / boardQueenHp(f.board!)!.hp), 9);
    // Her lit emblem drawing, untinted, no white ring, the bar in her colour and the chip after it.
    const particles = markerParticles(f, (x, y) => [x * 10, y * 10]).particles;
    expect(particles.find((p) => p.kind === `lit${queen.colony}`)).toMatchObject({ x: queen.x / 256 * 10, y: queen.y / 256 * 10, tint: 0xffffff });
    expect(particles.some((p) => p.kind === "ring" && p.tint === 0xffffff)).toBe(false);
    const colour = colonyTint(queen.colony), qx = queen.x / 256 * 10, barY = queen.y / 256 * 10 + QUEEN_EMBLEM.r + EMBLEM_BAR.gap + 1;
    const bar = barLines(particles, qx, barY), max = boardQueenHp(f.board!)!.hp;
    expect(bar.map((l) => l.tint)).toEqual([0x111111, colour, mixColour(colour, 0xffffff, QUEEN_CHIP)]);
    expect(pulse.chip).toBeGreaterThan(0);
    expect(bar[1]!.x0).toBeCloseTo(qx - EMBLEM_BAR.w / 2, 9);
    expect(bar[1]!.x1 - bar[1]!.x0).toBeCloseTo(EMBLEM_BAR.w * queen.hp! / max, 9);
    expect(bar[2]!.x0).toBeCloseTo(bar[1]!.x1, 9);
    expect(bar[2]!.x1 - bar[2]!.x0).toBeCloseTo(EMBLEM_BAR.w * pulse.chip / max, 9);
  });

  it("draw one chip for each of two queens losing health at once, from the end of her own fill and as long as her own loss", () => {
    const frame = frameAt(tick * TICK_MS + 40), max = boardQueenHp(frame.board!)!.hp;
    // The recorded board with two queens bitten in the same second, each with her own health and loss.
    const [a, b] = [0, 1].map((c) => streamQueens(frame.board!).find((q) => q.colony === c && q.lostTick === null)!);
    const bitten = [{ queen: { ...a!, hp: 0.7 * max }, lost: 0.1 * max }, { queen: { ...b!, hp: 0.4 * max }, lost: 0.25 * max }];
    frame.board = { ...frame.board!, queens: bitten.map((q) => q.queen) };
    frame.queenPulse = bitten.map(({ queen, lost }) => ({ colony: queen.colony, queenId: queen.id, x: queen.x / 256, y: queen.y / 256, biters: [], counts: [], target: null, chip: lost }));
    const markers = new BoardMarkers3D({ generateTexture: () => RenderTexture.create({ width: 11 * 128, height: 128 }), resolution: 1 } as unknown as Renderer, 4);
    markers.update(frame, (x, y, out) => { out.x = x * 10; out.y = y * 10; });
    const drawn = (markers.layer.particleChildren as Particle[]).filter((p) => p.texture.frame.x === MARKER_FRAMES.line.x);
    // A back, a fill and a chip for each queen, and no other bar line anywhere.
    expect(drawn.filter((p) => p.scaleY === 1.5)).toHaveLength(6);
    expect(markers.chips).toHaveLength(2);
    bitten.forEach(({ queen, lost }, i) => {
      const qx = queen.x / 256 * 10, y = queen.y / 256 * 10 + QUEEN_EMBLEM.r + EMBLEM_BAR.gap + 1, colour = colonyTint(queen.colony);
      const lines = barLines(drawn, qx, y);
      expect(lines.map((l) => l.tint)).toEqual([0x111111, colour, mixColour(colour, 0xffffff, QUEEN_CHIP)]);
      const left = qx - EMBLEM_BAR.w / 2, fillEnd = left + EMBLEM_BAR.w * queen.hp / max, chipEnd = fillEnd + EMBLEM_BAR.w * lost / max;
      [[left, left + EMBLEM_BAR.w], [left, fillEnd], [fillEnd, chipEnd]].forEach(([x0, x1], j) => {
        expect(lines[j]!.x0).toBeCloseTo(x0!, 9);
        expect(lines[j]!.x1).toBeCloseTo(x1!, 9);
      });
      // The rectangle kept clear of badges is the one drawn.
      const chip = markers.chips[i]!;
      [[chip.x0, fillEnd], [chip.x1, chipEnd], [chip.y0, y - EMBLEM_BAR.h / 2], [chip.y1, y + EMBLEM_BAR.h / 2]].forEach(([is, want]) => expect(is).toBeCloseTo(want!, 9));
    });
  });

  it("draw the lit emblem's disc mixed toward each colony's colour, and the unlit one's dark, each at its frame's centre", () => {
    const fills: { x: number; y: number; color: number }[] = [];
    type Ins = { action: string; data: { style: { color: number }; path: { shapePath: { shapePrimitives: { shape: { type: string; x: number; y: number; radius: number } }[] } } } };
    const generateTexture = ({ target }: { target: Container }) => {
      for (const i of (target.children[0] as Graphics).context.instructions as unknown as Ins[]) for (const { shape } of i.data.path.shapePath.shapePrimitives)
        if (i.action === "fill" && shape.type === "circle" && shape.radius === QUEEN_EMBLEM.r) fills.push({ x: shape.x, y: shape.y, color: i.data.style.color });
      return RenderTexture.create({ width: 11 * 128, height: 128 });
    };
    new BoardMarkers3D({ generateTexture, resolution: 1 } as unknown as Renderer, 4);
    // Two discs for each of the four colonies, and each frame's own disc exactly on its centre, across and down.
    expect(fills).toHaveLength(8);
    const at = (kind: keyof typeof MARKER_FRAMES, color: number) => { const c = MARKER_FRAMES[kind]; return { x: c.x + c.width / 2, y: c.y + c.height / 2, color }; };
    for (const c of [0, 1, 2, 3] as const) {
      expect(fills).toContainEqual(at(`lit${c}`, mixColour(0x0b0907, colonyTint(c), QUEEN_LIT)));
      expect(fills).toContainEqual(at(`queen${c}`, 0x0b0907));
    }
  });

  it("cut the chip to nothing at each whole match second", () => {
    const tps = f.board!.setup.ticksPerSecond;
    const boundary = biteTicks.find((t) => t % tps === 0 && simBites.has(t - 1))!;
    const at = frameAt(boundary * TICK_MS + 40);
    const before = frameAt((boundary - 1) * TICK_MS + 40);
    const chip = (frame: Frame) => frame.queenPulse.map((p) => p.chip);
    expect(chip(before).some((c) => c > 0)).toBe(true);
    expect(chip(at).every((c) => c === 0)).toBe(true);
  });

  it("start the chip again from the first message after a gap, never counting HP lost in the missing message", () => {
    const tps = f.board!.setup.ticksPerSecond;
    const hpAt = (m: StreamMessage, colony: number, id: number) => m.events.find((e): e is Extract<StreamEvent, { kind: "queenHp" }> => e.kind === "queenHp" && e.colony === colony && e.queenId === id)?.hp;
    // A bitten tick whose next two ticks are in its second and also drop her HP.
    const gap = biteTicks.find((t) => t % tps !== 0 && (t + 2) % tps > (t % tps) && simBites.get(t)!.some((b) => b.biters.length > 0 &&
      [t, t + 1, t + 2].every((u) => hpAt(messages.find((m) => m.tick === u)!, b.colony, b.queenId) !== undefined)))!;
    const b = simBites.get(gap)!.find((r) => r.biters.length > 0)!;
    const without = messages.filter((m) => m.tick !== gap);
    const pulse = (at: number) => frameAt(at * TICK_MS + 40, without).queenPulse.find((p) => p.colony === b.colony && p.queenId === b.queenId)!;
    expect(pulse(gap + 1).chip).toBe(0);
    const before = hpAt(messages.find((m) => m.tick === gap + 1)!, b.colony, b.queenId)!, after = hpAt(messages.find((m) => m.tick === gap + 2)!, b.colony, b.queenId)!;
    expect(pulse(gap + 2).chip).toBe(before - after);
    // Received without the gap, the same message's chip counts every drop since the second's first message.
    expect(frameAt((gap + 1) * TICK_MS + 40).queenPulse.find((p) => p.colony === b.colony && p.queenId === b.queenId)!.chip).toBeGreaterThan(0);
  });

  it("leave a recording without the records as it plays today", () => {
    const old = frameAt(tick * TICK_MS + 40, messages.map(withoutQueenBites));
    expect(old.queenPulse).toEqual([]);
    expect(old.hits.length).toBeGreaterThan(0);
    expect(old.hits.every((h) => h.pulse === undefined)).toBe(true);
    const queen = old.board!.queens!.find((q) => q.colony === record.colony && q.id === record.queenId)!;
    expect(emblemState(queen, old)).toMatchObject({ lit: false, chip: 0 });
    expect(emblemState(queen, old)!.flash).toBeGreaterThan(0.8);
  });

  it("show a joiner the bites under way from its first message, its chip only from what it has seen", () => {
    // A tick whose bitten ant survives it: a joiner gets no death event, so it sees no corpse of one that did not.
    const join = biteTicks.find((t) => simBites.get(t)!.some((b) => b.biters.length > 0 && b.targetId !== null &&
      messages.find((m) => m.tick === t)!.ants.id.includes(b.targetId)))!;
    const joinRecord = simBites.get(join)!.find((b) => b.biters.length > 0 && b.targetId !== null)!;
    const decoded = messages.map((m) => decodeMessage(encodeMessage(m)));
    const model = new SpectatorState(decoded[0]!.full!, decoded[0]!.tick, decoded[0]!.ants);
    for (const m of decoded.slice(1)) { if (m.tick > join) break; model.apply(m); }
    const joined = decodeMessage(encodeMessage(model.message()));
    expect(joined.events.filter((e) => e.kind === "queenBites")).toEqual(recorded.get(join));
    const p = new Playback(), g = new Frame();
    p.push(joined, join * TICK_MS);
    p.sample(join * TICK_MS + RENDER_DELAY_MS, g);
    const pulse = g.queenPulse.find((q) => q.colony === joinRecord.colony && q.queenId === joinRecord.queenId)!;
    expect(pulse.target?.id).toBe(joinRecord.targetId);
    expect(pulse.biters.length).toBeGreaterThan(0);
    expect(pulse.chip).toBe(0);
  });
});

describe("the ants biting her", () => {
  const tick = biteTicks.find((t) => simBites.get(t)!.some((b) => b.biters.length > 0))!;
  const f = frameAt(tick * TICK_MS + 40);
  const pulse = f.queenPulse.find((p) => p.biters.length > 0)!;
  const index = (id: number) => Array.from(f.id.subarray(0, f.count)).indexOf(id);
  // Her ring as drawn at a zoom where the nearest biter's head reaches it: a biter farther than its lean and head can
  // reach keeps the pose without a contact, as an ant biting another ant does.
  const nearest = Math.min(...pulse.biters.map((id) => Math.hypot(f.x[index(id)]! - pulse.x, f.y[index(id)]! - pulse.y)));
  const ring = nearest - 0.25;

  it("take the bite pose aimed at her ring, the contact on it and drawn apart from ant-on-ant contacts", () => {
    const bites = new Bites();
    bites.queenRing = () => ring;
    bites.update(f, true);
    for (const id of pulse.biters) {
      const pose = bites.pose(index(id), 0.5)!;
      expect(pose).not.toBeNull();
      expect(Math.hypot(pose.contact.x - pulse.x, pose.contact.y - pulse.y)).toBeCloseTo(ring, 9);
      // Under reduced motion: held at contact, jaws closed.
      expect(pose.jawOpen).toBe(0);
    }
    const contacts = bites.queenContacts(0.5);
    expect(contacts.length).toBeGreaterThan(0);
    // Out of reach of a narrower ring: the pose stays, with no contact.
    const far = new Bites();
    far.queenRing = () => 0.1;
    far.update(f, true);
    for (const id of pulse.biters) if (Math.hypot(f.x[index(id)]! - pulse.x, f.y[index(id)]! - pulse.y) > 0.1 + 0.18 + 0.45 + 0.05) {
      expect(far.pose(index(id), 0.5)).not.toBeNull();
      expect(far.queenContacts(0.5)).not.toContainEqual(far.pose(index(id), 0.5)!.contact);
    }
    for (const c of contacts) expect(Math.hypot(c.x - pulse.x, c.y - pulse.y)).toBeCloseTo(ring, 9);
    const antContacts = bites.contacts(0.5);
    for (const c of antContacts) expect(contacts).not.toContainEqual(c);
  });

  it("draw the shared pose's turned, leaning body on the board, aimed at her ring", () => {
    // Ants3D draws each ant from the shared pose (bite.ts): heading, leaned body point and head offset.
    const engine = new NullEngine(), scene = new Scene(engine);
    try {
      const L = 0.5, ground = new Ground(scene, f.board!.setup.mapW, f.board!.setup.mapH);
      const ants3d = new Ants3D(scene, ground, L, COLONY_RGB);
      ants3d.queenRing = () => ring;
      const bites = new Bites();
      bites.queenRing = () => ring;
      ants3d.update(f);
      bites.update(f);
      let checked = 0;
      for (const id of pulse.biters) {
        const i = index(id), soldier = f.caste[i] === 1, size = L * (soldier ? 2 : 1);
        const pose = bites.pose(i, size)!, body = bites.bodyPosition(i, size)!;
        const mesh = scene.getMeshByName(`${soldier ? "soldiers" : "ants"}${f.colony[i]}`) as Mesh;
        const m = mesh._thinInstanceDataStorage.matrixData!;
        let found = false;
        for (let o = 0; o < mesh.thinInstanceCount * 16; o += 16) {
          if (Math.abs(m[o + 12]! - body.x) > 1e-4 || Math.abs(m[o + 14]! - (ground.mapH - body.y)) > 1e-4) continue;
          const heading = -Math.atan2(m[o + 2]!, m[o]!);
          expect(Math.abs(((heading - pose.rotation + 3 * Math.PI) % (2 * Math.PI)) - Math.PI)).toBeLessThan(1e-4);
          found = true;
        }
        expect(found).toBe(true);
        // Leaned toward her: its body is no farther from her than where it stands.
        expect(Math.hypot(body.x - pulse.x, body.y - pulse.y)).toBeLessThanOrEqual(Math.hypot(f.x[i]! - pulse.x, f.y[i]! - pulse.y) + 1e-9);
        checked++;
      }
      expect(checked).toBeGreaterThan(0);
    } finally { scene.dispose(); engine.dispose(); }
  });

  it("face her once their bodies have turned", () => {
    const later = frameAt(tick * TICK_MS + 99);
    for (const id of pulse.biters) {
      const i = Array.from(later.id.subarray(0, later.count)).indexOf(id);
      if (i < 0 || later.drawRotation === null) continue;
      const bearing = Math.atan2(pulse.y - later.y[i]!, pulse.x - later.x[i]!);
      const off = Math.abs(((later.drawRotation[i]! - bearing + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      // The body turns at the shared capped rate; it has turned toward her, never away.
      const first = Math.abs(((f.drawRotation![index(id)]! - bearing + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      expect(off).toBeLessThanOrEqual(first + 1e-9);
    }
  });
});

describe("the cues' layout", () => {
  const names = colonyNamesOf(messages[0]!.full!.setup).map(cueName);
  const tick = biteTicks.find((t) => simBites.get(t)!.some((b) => b.biters.length > 0 && b.targetId !== null))!;
  const f = frameAt(tick * TICK_MS + 40);
  const scale = 24;
  const board = { toScreen: (x: number, y: number): [number, number] => [x * scale, y * scale], bodyPx: (_x: number, _y: number, soldier: boolean) => (soldier ? 28 : 14) };
  const screen = { w: 4000, h: 4000 };

  it("names the biters' colonies and the bitten ant's, sized by its body, clear of the emblems and of each other", () => {
    const placed = layoutCues(f, board, screen, []);
    const pulse = f.queenPulse.find((p) => p.biters.length > 0 && p.target !== null)!;
    const stack = placed.stacks.find((s) => s.queen === pulse)!;
    expect(stack.rows.map((r) => r.text)).toEqual(pulse.counts.flatMap((n, c) => (n > 0 ? [`${n} ${names[c]}`] : [])));
    const tab = placed.tabs[0]!;
    expect(tab.text).toBe(names[pulse.target!.colony]);
    const bracket = placed.brackets.find((b) => b.queen === pulse)!;
    expect(bracket.side).toBe(bracketBox(pulse.target!.soldier ? 28 : 14));
    expect(bracket.side).toBeGreaterThanOrEqual(CUE_BRACKETS.min);
    const [qx, qy] = board.toScreen(pulse.x, pulse.y);
    expect(overlaps(stack.rect, emblemRect(qx, qy))).toBe(false);
    for (const r of placed.reserved) for (const o of placed.reserved) if (r !== o) expect(overlaps(r, o)).toBe(false);
    expect(placed.reserved).toHaveLength(placed.stacks.length + placed.tabs.length);
  });

  it("moves a stack to its next spot when a panel covers the first, and never drops it", () => {
    const pulse = f.queenPulse.find((p) => p.biters.length > 0)!;
    const [qx, qy] = board.toScreen(pulse.x, pulse.y);
    const first = layoutCues(f, board, screen, []).stacks.find((s) => s.queen.colony === pulse.colony && s.queen.queenId === pulse.queenId)!;
    const spots = stackSpots(qx, qy, first.rect.x1 - first.rect.x0, first.rect.y1 - first.rect.y0);
    expect(first.rect).toEqual(spots[0]);
    const moved = layoutCues(f, board, screen, [spots[0]!]).stacks.find((s) => s.queen.colony === pulse.colony && s.queen.queenId === pulse.queenId)!;
    expect(moved.rect).toEqual(spots[1]);
    const everywhere = layoutCues(f, board, screen, [{ x0: 0, y0: 0, x1: screen.w, y1: screen.h }]).stacks;
    expect(everywhere.length).toBe(layoutCues(f, board, screen, []).stacks.length);
  });

  it("keeps every cue of a queen on screen whole at a 320 px window's edge under a HUD panel, never cut", () => {
    const pulse = f.queenPulse.find((p) => p.biters.length > 0 && p.target !== null)!;
    const small = { w: 320, h: 844 }, hud = { x0: 0, y0: 0, x1: 320, y1: 300 };
    // Her emblem at the board's top-right corner, one pixel under the HUD: no spot of hers is both clear and whole.
    const edge = { ...board, toScreen: (x: number, y: number): [number, number] => [318 + (x - pulse.x) * scale, 301 + (y - pulse.y) * scale] };
    const placed = layoutCues(f, edge, small, [hud]);
    const whole = (r: { x0: number; y0: number; x1: number; y1: number }) => r.x0 >= 0 && r.y0 >= 0 && r.x1 <= small.w && r.y1 <= small.h && !overlaps(r, hud);
    const stack = placed.stacks.find((s) => s.queen === pulse)!;
    expect(whole(stack.rect)).toBe(true);
    const [tx, ty] = edge.toScreen(...((): [number, number] => { const i = Array.from(f.id.subarray(0, f.count)).indexOf(pulse.target!.id); return [f.drawX?.[i] ?? f.x[i]!, f.drawY?.[i] ?? f.y[i]!]; })());
    if (tx >= 0 && ty >= 0 && tx <= small.w && ty <= small.h) for (const t of placed.tabs) expect(whole(t.rect)).toBe(true);
  });

  it("places a tab clear of the count stack when both fall back at that edge, neither cut nor covered", () => {
    // Her emblem at (318, 301) one pixel under a HUD panel ending at y = 300, the ant she bites at (310, 310), two biters.
    const queen = { id: 0, colony: 0, x: 318 * 256, y: 301 * 256, foundedTick: 0, lostTick: null, overrun: 0, hp: 50_000 };
    const pulse: QueenPulse = { colony: 0, queenId: 0, x: 318, y: 301, biters: [1, 2], counts: [0, 2], target: { id: 9, colony: 1, soldier: false, dead: false }, chip: 0 };
    const frame = { board: { ...f.board!, queens: [queen] }, queenPulse: [pulse], count: 1, id: Uint32Array.of(9), x: Float32Array.of(310), y: Float32Array.of(310),
      drawX: null, drawY: null, corpses: [] } as unknown as Frame;
    const identity = { toScreen: (x: number, y: number): [number, number] => [x, y], bodyPx: () => 14 };
    const small = { w: 320, h: 844 }, hud = { x0: 0, y0: 0, x1: 320, y1: 300 };
    const placed = layoutCues(frame, identity, small, [hud]);
    expect(placed.stacks).toHaveLength(1);
    expect(placed.tabs).toHaveLength(1);
    const stack = placed.stacks[0]!.rect, tab = placed.tabs[0]!.rect;
    for (const r of [stack, tab]) {
      expect(r.x0 >= 0 && r.y0 >= 0 && r.x1 <= small.w && r.y1 <= small.h).toBe(true);
      expect(overlaps(r, hud)).toBe(false);
      expect(overlaps(r, emblemRect(318, 301))).toBe(false);
    }
    expect(overlaps(stack, tab)).toBe(false);
    expect(placed.stacks[0]!.rows[0]!.text).toBe(`2 ${names[1]}`);
  });

  it("tries normal spots then the nearest clear grid spot within reach; on exhaustion draws the first spot on top", () => {
    const stack = layoutCues(f, board, screen, []).stacks[0]!;
    const r = stack.rect;
    const [x, y] = board.toScreen(stack.queen.x, stack.queen.y);
    const spots = stackSpots(x, y, r.x1 - r.x0, r.y1 - r.y0);
    const place = (markers: typeof spots) => layoutCues(f, board, screen, [], markers).stacks[0]!;
    expect(place([spots[0]!]).rect).toEqual(spots[1]);
    const near = place(spots);
    expect(near.onTop).toBe(false);
    expect(near.rect).toEqual({ ...r, y0: r.y0 - 24, y1: r.y1 - 24 }); // height 18 + gap 4, rounded up to the 4 px grid
    expect(near.leader.slice(2)).toEqual([near.rect.x0, near.rect.y0 + near.rowH / 2]);
    const top = place([{ x0: x - 300, y0: y - 300, x1: x + 300, y1: y + 300 }]);
    expect(top.onTop).toBe(true);
    expect(top.rect).toEqual(spots[0]);
  });

  it("reserves only the visible damage segment and paints it above fixed markers and unavoidable badges", () => {
    const frame = frameAt(biteTicks.find(t => t % 10 > 1 && simBites.has(t - 1))! * TICK_MS + 40);
    const markers = new MarkerSpecs3D();
    const project = (x: number, y: number, out: { x: number; y: number }) => { [out.x, out.y] = board.toScreen(x, y); };
    markers.update(frame, project, false);
    const bitten = streamQueens(frame.board!).filter((q) => (emblemState(q, frame)?.chip ?? 0) > 0);
    expect(bitten.length).toBeGreaterThan(0);
    expect(markers.chips).toHaveLength(bitten.length);
    // Right after the HP left, on the bar beneath each queen's emblem.
    bitten.forEach((queen, i) => {
      const reserved = markers.chips[i]!, state = emblemState(queen, frame)!, [qx, qy] = board.toScreen(queen.x / 256, queen.y / 256);
      expect(reserved.x0).toBeCloseTo(qx + EMBLEM_BAR.w * (state.bar! - 0.5), 9);
      expect(reserved.x1 - reserved.x0).toBeCloseTo(EMBLEM_BAR.w * state.chip, 9);
      expect(reserved.y0).toBeCloseTo(qy + QUEEN_EMBLEM.r + EMBLEM_BAR.gap + 1 - EMBLEM_BAR.h / 2, 9);
    });
    const chip = markers.chips[0]!;
    const cues = new QueenBiteCues();
    const raised = cues.aboveBadges.children[0] as Graphics;
    expect(chip.x1 - chip.x0).toBeGreaterThan(0);
    expect(chip.x1 - chip.x0).toBeLessThan(EMBLEM_BAR.w);
    expect(chip.y1 - chip.y0).toBe(EMBLEM_BAR.h);
    expect(cues.update(frame, board, screen, [], [chip], [chip])).toContain(chip);
    cues.drawLabels([], [chip]);
    expect(raised.context.instructions).toHaveLength(1);
    cues.update(frame, board, screen, [], [], [chip]);
    cues.drawLabels([chip]);
    expect(raised.context.instructions).toHaveLength(1);
    cues.drawLabels([]);
    expect(raised.context.instructions).toHaveLength(0);
    const none = new Frame();
    markers.update(none, project, false);
    expect(markers.chips).toEqual([]);
  });

  it("moves a squad badge whose first spot covers a damage chip to a spot clear of it", () => {
    const frame = frameAt(biteTicks.find(t => t % 10 > 1 && simBites.has(t - 1))! * TICK_MS + 40);
    const markers = new MarkerSpecs3D();
    markers.update(frame, (x, y, out) => { [out.x, out.y] = board.toScreen(x, y); }, false);
    const r = 7;
    const chip = markers.chips[0]!;
    // The anchor ant one badge step below the chip's middle: the badge's first spot, above the ant, covers the chip.
    const anchor = [0, Math.round((chip.x0 + chip.x1) / 2), Math.round((chip.y0 + chip.y1) / 2) + r + 6] as const;
    // As the board's step calls them: the cues reserve the chips, and the marks' layout places the badges clear of them.
    const badge = (chips: typeof markers.chips) => {
      const words = new Words(screen), cues = new QueenBiteCues();
      const cueRects = cues.update(frame, board, screen, [], words.projectMarkers(frame, board.toScreen, 1), chips);
      words.update(frame, board.toScreen, [], 1, [anchor], r, board.toScreen, cueRects);
      return words.badges.get(0)!;
    };
    const first = { x0: anchor[1] - r, y0: anchor[2] - 2 * r - 6, x1: anchor[1] + r, y1: anchor[2] - 6 };
    expect(badge([])).toEqual(first);
    expect(overlaps(first, chip)).toBe(true);
    const moved = badge([chip]);
    expect(moved).not.toEqual(first);
    expect(overlaps(moved, chip)).toBe(false);
  });

  it("raises a chip where only the outer stroke of a linked flyer patrol marker touches it", () => {
    const words = new Words(screen), cues = new QueenBiteCues();
    const mark = (id: number, tileX: number): StreamMark => ({ id, tileX, tileY: 8, agent: 0, colony: 0,
      words: [], verb: "PATROL", caste: "flyer", count: 3, answered: 1, claimed: 1, laidTick: id });
    const marks = [mark(1, 8), mark(2, 6)];
    const project = (x: number, y: number): [number, number] => [20 * x, 20 * y];
    const markerFrame = (ms: StreamMark[]) => Object.assign(new Frame(), f, { board: { ...f.board!, setup: { ...f.board!.setup, gridScale: 2 }, marks: ms },
      chainMarks: ms, marks: ms.map(m => ({ mark: m, ageMs: 5000 })) });
    words.update(markerFrame(marks), project, [], "linked");
    expect(words.drawnRoutes()[0]?.ids).toEqual([1, 2]);
    const { x, y } = words.markers()[0]!;
    // Place the chip's near end a quarter pixel inside the outer edge, beyond the plain marker box.
    const px = x + AIR_ROUTE.ringR + AIR_ROUTE.ringW / 2 - 0.25;
    const q = f.board!.queens![0]!, hp = boardQueenHp(f.board!)!.hp;
    const frame = Object.assign(new Frame(), f, { board: { ...f.board!, queens: [{ ...q, hp: hp / 2 }] },
      queenPulse: [{ ...f.queenPulse[0]!, colony: q.colony, queenId: q.id, chip: hp / 8 }] });
    const point = (): [number, number] => [px, y - 16];
    const board3d = new MarkerSpecs3D();
    board3d.update(frame, (_x, _y, out) => { [out.x, out.y] = point(); }, false);
    const chips = board3d.chips;
    expect(chips).toHaveLength(1);
    expect(chips[0]!.x0).toBeCloseTo(px);
    expect(overlaps(markerRect(x, y), chips[0]!)).toBe(false);
    const paint = (ms: StreamMark[]) => {
      words.update(markerFrame(ms), project, [], ms.length);
      cues.update(frame, board, screen, [], [], chips);
      cues.drawLabels([], words.chipObstacles);
      return (cues.aboveBadges.children[0] as Graphics).context.instructions.length;
    };
    expect(paint(marks)).toBe(1);
    expect(paint([marks[0]!])).toBe(0); // unlinked: no outer ring is drawn
  });

  it("raises only the colliding label's drawing, including when a badge cannot step aside", () => {
    const cues = new QueenBiteCues();
    cues.update(f, board, screen, [], []);
    const stack = cues.placed.stacks[0]!, r = stack.rect;
    expect(stack.onTop).toBe(false);
    // The only marker-free badge spot is on the count row. Retain both drawings.
    const [cx, cy] = [(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2].map(Math.round);
    const dots = [{ x0: 0, y0: 0, x1: cx - 7, y1: screen.h }, { x0: cx + 7, y0: 0, x1: screen.w, y1: screen.h },
      { x0: 0, y0: 0, x1: screen.w, y1: cy - 7 }, { x0: 0, y0: cy + 7, x1: screen.w, y1: screen.h }];
    const badges = placeBadges(new Placer(screen.w, screen.h, [...dots, ...cues.placed.reserved]), [[0, cx!, cy! + 13]], 7, dots, [], cues.placed.reserved);
    expect(badges.size).toBe(1);
    expect(overlaps(badges.get(0)!, r)).toBe(true);
    const texts = (layer: Container): string[] => layer.children.flatMap(c => c instanceof BitmapText ? (c.visible ? [c.text] : []) : texts(c));
    const paint = () => cues.aboveBadges.children.flatMap(c => c instanceof Graphics ? c.context.instructions.map(i => i.action) : []);
    cues.drawLabels([...badges.values()]);
    expect(texts(cues.aboveBadges)).toEqual(stack.rows.map(row => row.text));
    expect(paint()).toEqual(["stroke", ...stack.rows.flatMap(() => ["fill", "fill"])]); // leader, plate and bar
    expect(texts(cues.layer)).toContain(cues.placed.tabs[0]!.text);
    cues.drawLabels([]);
    expect(texts(cues.aboveBadges)).toEqual([]);
    expect(paint()).toEqual([]);
  });

  it("draws nothing for a frame without records", () => {
    const empty: Pick<Frame, "queenPulse"> = { queenPulse: [] as QueenPulse[] };
    expect(layoutCues({ ...f, ...empty }, board, screen, [])).toEqual({ stacks: [], tabs: [], brackets: [], reserved: [] });
  });
});
