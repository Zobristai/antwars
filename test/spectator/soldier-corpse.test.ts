import { expect, it, vi } from "vitest";
import { Texture, type IParticle, type Particle, type Renderer } from "pixi.js";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import type { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { decodeMessage, SUB_TILE, type StreamMessage } from "../../src/live/format.ts";
import { TICK_MS } from "../../src/live/snapshot.ts";
import { scale2Packets } from "../../web/capture/scale2-recording.ts";
import { CORPSE_FADE_MS, Frame, Playback, RENDER_DELAY_MS } from "../../web/src/buffer.ts";
import { BITE_CONTACT_MS, headFront, renderedBiteContacts } from "../../web/src/bite.ts";
import { Ants, SOLDIER_SCALE } from "../../web/src/ants.ts";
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

it("keeps live sizes through the last bite and fade, including a recovered soldier death", () => {
  const playback = new Playback(), frame = new Frame();
  const ants = new Ants({ generateTexture: () => Texture.WHITE } as unknown as Renderer, 10, 10);
  const engine = new NullEngine(), scene = new Scene(engine);
  const ground = new Ground(scene, full.setup.mapW, full.setup.mapH);
  const ants3d = new Ants3D(scene, ground, 0.5, COLONY_RGB);
  const mesh = (name: string) => scene.getMeshByName(name) as Mesh;
  const size = (p: IParticle) => [p.texture.orig.width * p.scaleX, p.texture.orig.height * p.scaleY];
  const draw = (tick: number) => {
    playback.push(message(tick), tick * TICK_MS);
    expect(playback.sample(tick * TICK_MS + RENDER_DELAY_MS, frame)).toBe(true);
    ants.update(frame); ants3d.update(frame);
  };
  try {
    draw(0);
    const soldier = size(ants.antLayer.particleChildren[1]!), worker = size(ants.antLayer.particleChildren[2]!);
    const soldier3d = mesh("soldiers0").thinInstanceGetWorldMatrices()[0]!.m[5]!;
    const worker3d = mesh("ants0").thinInstanceGetWorldMatrices()[0]!.m[5]!;
    expect(soldier).toEqual(worker.map(x => x * SOLDIER_SCALE));
    expect(soldier3d).toBe(worker3d * SOLDIER_SCALE);

    draw(1);
    expect(frame.corpses.map(c => [c.antId, c.caste])).toEqual([[2, 1], [3, 0], [4, 1]]);
    const bodies = ants.corpseLayer.particleChildren as Particle[];
    const herd = mesh("corpses0");
    expect(bodies[0]!.texture.trim).not.toBeNull();
    expect(bodies.map(size)).toEqual([soldier, worker, soldier]);
    // Babylon caches world matrices across frames. Read the actual updated instance buffer.
    const scales = () => Array.from({ length: herd.thinInstanceCount }, (_, i) => herd._thinInstanceDataStorage.matrixData![16 * i + 5]);
    expect(scales()).toEqual([soldier3d, -worker3d, -soldier3d]);
    ants.setFit(20, 10);
    expect(size(bodies[0]!)[0]).toBe(4); // The bite texture is already soldier-sized.
    ants.setFit(10, 10);

    draw(2);
    expect(bodies[0]!.texture).toBe(bodies[1]!.texture);
    expect(bodies.map(size)).toEqual([soldier, worker, soldier]);
    expect(bodies[0]!.alpha).toBeCloseTo(0.9 * (1 - TICK_MS / CORPSE_FADE_MS));
    expect(scales()).toEqual([-soldier3d, -worker3d, -soldier3d]);
    const top = Math.max(...Array.from(herd.getVerticesData("position")!).filter((_, i) => i % 3 === 1));
    expect(herd._thinInstanceDataStorage.matrixData![13]! - top * soldier3d).toBeGreaterThan(ground.heightAt(3, 3));

    // The HUD can refit after update, immediately before rendering the curled bodies.
    ants.setFit(20, 10);
    expect(bodies.map(p => size(p)[0])).toEqual([4, 2, 4]);
    ants.setFit(10, 10);
    expect(bodies.map(size)).toEqual([soldier, worker, soldier]);

    // Same pool length and texture: changing caste alone must refresh static vertices.
    const upload = vi.spyOn(ants.corpseLayer, "update");
    frame.corpses.push(frame.corpses.shift()!);
    ants.update(frame);
    expect(bodies.map(size)).toEqual([worker, soldier, soldier]);
    expect(upload).toHaveBeenCalled();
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
    return m[12]! + m[0]! * (headFront("3d", 0) + offset);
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
    expect(front("corpses1")).toBeCloseTo(victim.x - scale * headFront("3d", 0), 5);
    expect(front("ants0")).toBeCloseTo(front("corpses1"), 5);
    expect(renderedBiteContacts(frame)[0]!.x).toBeCloseTo(front("corpses1"), 5);

    const ants = new Ants({ generateTexture: () => Texture.WHITE } as unknown as Renderer, 10, 10);
    ants.update(frame);
    const head = ants.antLayer.particleChildren[1]!;
    expect(head.x + headFront("2d", 0)).toBeCloseTo(victim.x - scale * headFront("2d", 0), 5);
  } finally { scene.dispose(); engine.dispose(); }
});
