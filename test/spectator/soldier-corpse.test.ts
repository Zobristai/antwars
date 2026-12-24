import { expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { decodeMessage, SUB_TILE, type StreamMessage } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";
import { CORPSE_FADE_MS, Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { BITE_CONTACT_MS, headFront, renderedBiteContacts } from "../../web/src/bite.ts";
import { SOLDIER_SCALE } from "../../web/src/ants.ts";
import { Ants3D } from "../../web/src/board3d/ants3d.ts";
import { COLONY_RGB, Ground } from "../../web/src/board3d/ground.ts";

const full = decodeMessage(scale2Packets(1)[0]!).full!;

function message(tick: number): StreamMessage {
  // Soldier 2 dies mid-bite, worker 3 dies normally, soldier 4's death event is lost.
  const count = tick === 0 ? 4 : 1;
  return {
    tick, full: tick === 0 ? full : null,
    ants: {
      count, id: Uint32Array.of(1, 2, 3, 4).slice(0, count), colony: Uint8Array.of(1, 0, 0, 0).slice(0, count),
      x: Uint16Array.from([4, 3, 6, 8].slice(0, count), x => x * SUB_TILE), y: new Uint16Array(count).fill(3 * SUB_TILE),
      heading: new Uint8Array(count), agent: new Int16Array(count).fill(-1),
      caste: Uint8Array.of(0, 1, 0, 1).slice(0, count), carrying: new Uint8Array(count),
    },
    events: tick === 1 ? [
      { kind: "fight", antId: 2, targetId: 1, colony: 0, tileX: 3, tileY: 3 },
      { kind: "death", antId: 2, colony: 0, x: 3 * SUB_TILE, y: 3 * SUB_TILE },
      { kind: "death", antId: 3, colony: 0, x: 6 * SUB_TILE, y: 3 * SUB_TILE },
    ] : [],
  };
}

it("keeps live sizes through the last bite, the fade and a changed order, and follows a new ant length", () => {
  const playback = new Playback(), frame = new Frame();
  const engine = new NullEngine(), scene = new Scene(engine);
  const ground = new Ground(scene, full.setup.mapW, full.setup.mapH);
  const ants3d = new Ants3D(scene, ground, 0.5, COLONY_RGB);
  const mesh = (name: string) => scene.getMeshByName(name) as Mesh;
  // What the graphics card would hold: a copy of each instance buffer as it is uploaded, not the array the board writes to.
  const uploads = new Map<unknown, Float32Array>();
  vi.spyOn(engine, "updateDynamicVertexBuffer").mockImplementation((buffer, data) => { uploads.set(buffer, Float32Array.from(data as Float32Array)); });
  /** Each body's length along its own x, y and z axes, y negative on its back, from the matrices uploaded since the last call. */
  const sizes = (name: string) => {
    const herd = mesh(name), buffer = herd._thinInstanceDataStorage.matrixBuffer!.getBuffer(), m = uploads.get(buffer);
    expect(m, `${name} uploaded`).toBeDefined();
    uploads.delete(buffer);
    return Array.from({ length: herd.thinInstanceCount }, (_, i) => [0, 4, 8].map((axis) => {
      const o = 16 * i + axis;
      return Math.hypot(m![o]!, m![o + 1]!, m![o + 2]!) * (axis === 4 ? Math.sign(m![o + 1]!) : 1);
    }));
  };
  const expectSizes = (name: string, want: readonly number[]) => {
    const got = sizes(name);
    expect(got).toHaveLength(want.length);
    want.forEach((length, i) => [Math.abs(length), length, Math.abs(length)].forEach((axis, k) => expect(got[i]![k], `${name} ${i} ${"xyz"[k]}`).toBeCloseTo(axis, 5)));
  };
  const draw = (tick: number) => {
    playback.push(message(tick), tick * TICK_MS);
    expect(playback.sample(tick * TICK_MS + RENDER_DELAY_MS, frame)).toBe(true);
    ants3d.update(frame);
  };
  const worker = 0.5, soldier = worker * SOLDIER_SCALE;
  try {
    draw(0);
    expectSizes("soldiers0", [soldier, soldier]);
    expectSizes("ants0", [worker]);

    // The last bite: soldier 2 is still on its feet, the other two lie on their backs.
    draw(1);
    expect(frame.corpses.map(c => [c.antId, c.caste])).toEqual([[2, 1], [3, 0], [4, 1]]);
    expectSizes("corpses0", [soldier, -worker, -soldier]);

    draw(2);
    const herd = mesh("corpses0");
    const alpha = () => herd.getVertexBuffer("instanceColor")!.getFloatData(herd.thinInstanceCount, true)![3];
    expect(alpha()).toBeCloseTo(0.9 * (1 - TICK_MS / CORPSE_FADE_MS));
    expectSizes("corpses0", [-soldier, -worker, -soldier]);
    const top = Math.max(...Array.from(herd.getVerticesData("position")!).filter((_, i) => i % 3 === 1));
    expect(herd._thinInstanceDataStorage.matrixData![13]! - top * soldier).toBeGreaterThan(ground.heightAt(3, 3));

    // Same herd, count and time: a changed order alone must upload each body's size again.
    frame.corpses.push(frame.corpses.shift()!);
    ants3d.update(frame);
    expectSizes("corpses0", [-worker, -soldier, -soldier]);

    // Later in the fade they are fainter, never smaller.
    for (const ageMs of [CORPSE_FADE_MS / 2, CORPSE_FADE_MS - 1]) {
      frame.corpses = frame.corpses.map(c => ({ ...c, ageMs }));
      ants3d.update(frame);
      expect(alpha()).toBeCloseTo(0.9 * (1 - ageMs / CORPSE_FADE_MS));
      expectSizes("corpses0", [-worker, -soldier, -soldier]);
    }

    // The page gives the ants a new length when its layout changes. The dead take it with the living.
    ants3d.lengthTiles = 2 * worker;
    ants3d.update(frame);
    expectSizes("ants1", [2 * worker]);
    expectSizes("corpses0", [-2 * worker, -2 * soldier, -2 * soldier]);
  } finally { scene.dispose(); engine.dispose(); }
});

it("does not borrow a soldier caste from a previous match for an unseen ant", () => {
  const playback = new Playback(), frame = new Frame();
  playback.push(message(0), 0);
  playback.push({ ...message(1), full: { ...full, match: 42 } }, TICK_MS);
  expect(playback.sample(TICK_MS + RENDER_DELAY_MS, frame)).toBe(true);
  expect(frame.corpses.map(c => c.caste)).toEqual([0, 0]);
});

it.each([0, 1])("meets the drawn head of a caste %i corpse as both attacker and target", caste => {
  const engine = new NullEngine(), scene = new Scene(engine);
  const ants3d = new Ants3D(scene, new Ground(scene, 8, 8), 1, COLONY_RGB);
  const frame = new Frame(); frame.ensure(1); frame.count = 1;
  frame.tick = 11; frame.renderMs = 1000 + BITE_CONTACT_MS;
  frame.id[0] = 1; frame.x[0] = 2; frame.y[0] = 2; frame.alpha[0] = 1;
  const corpse = { antId: 2, caste, x: 3, y: 2, colony: 1, heading: Math.PI, ageMs: 50 };
  frame.corpses = [corpse];
  const attack = { a: 1, b: 2, tick: 10, terminalTick: 11 };
  const scale = caste ? SOLDIER_SCALE : 1;
  // Both heads are on the x axis. Apply the uploaded local head offset and instance transform.
  const front = (name: string) => {
    const mesh = scene.getMeshByName(name) as Mesh;
    const m = mesh._thinInstanceDataStorage.matrixData!;
    const offset = mesh.getVertexBuffer("aHead")!.getFloatData(2, true)![0]!;
    return m[12]! + m[0]! * (headFront(0) + offset);
  };
  try {
    frame.engagements = [attack, { a: 2, b: 1, tick: 10, terminalTick: 11, caste }];
    ants3d.update(frame);
    expect(front("corpses1")).toBeCloseTo(2.5, 5);
    expect(front("ants0")).toBeCloseTo(2.5, 5);
    expect(renderedBiteContacts(frame)[0]!.x).toBeCloseTo(2.5, 5);

    // A different victim has no attack of its own and no residual lean from the first bite.
    const victim = { ...corpse, antId: 3, x: caste ? 3.1 : 2.8 };
    frame.corpses = [victim];
    frame.engagements = [{ ...attack, b: victim.antId }];
    ants3d.update(frame);
    expect(front("corpses1")).toBeCloseTo(victim.x - scale * headFront(0), 5);
    expect(front("ants0")).toBeCloseTo(front("corpses1"), 5);
    expect(renderedBiteContacts(frame)[0]!.x).toBeCloseTo(front("corpses1"), 5);
  } finally { scene.dispose(); engine.dispose(); }
});
