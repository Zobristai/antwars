// The board's grass stands only where the look's soil is grass, clear of water, boulders, nests and food.
import { afterEach, expect, it } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import { SUB_TILE } from "../../src/live/format.ts";
import { setBoardLook } from "../../web/src/board-look.ts";
import { Grass3D } from "../../web/src/board3d/grass.ts";
import { Ground } from "../../web/src/board3d/ground.ts";
import { STEPPE_LOOK, grassAt } from "../../web/src/ui/steppe-look.ts";

const W = 64, H = 48;
const scene = () => {
  const ground = new Ground(new Scene(new NullEngine()), W, H, 2);
  const terrain = { mapId: "m", mapName: "m", water: [[0, 0, 10, 48]], rocks: [[30, 10, 6, 6, 0]] };
  const board = { setup: { terrain, queens: [[40 * SUB_TILE, 30 * SUB_TILE]] }, food: new Uint32Array(W * H),
    queens: [{ id: 0, colony: 0, x: 40 * SUB_TILE, y: 30 * SUB_TILE, foundedTick: 0, lostTick: null, overrun: 0 }] };
  ground.water.update(terrain as never);
  const grass = new Grass3D(ground.mesh.getScene(), ground);
  const update = (tilePx = 10) => grass.update({ board } as never, tilePx);
  // The drawn tufts' places in tiles, from the instance matrices.
  const at = () => Array.from({ length: grass.mesh.thinInstanceCount }, (_, k) => [grass.matrices[k * 16 + 12]!, H - grass.matrices[k * 16 + 14]!] as const);
  return { board, grass, update, at };
};
afterEach(() => setBoardLook(null));

it("stands on the look's grass alone, off water, boulders and nests", () => {
  const { grass, update, at } = scene();
  update();
  expect(grass.mesh.isEnabled()).toBe(false);
  setBoardLook({ ...STEPPE_LOOK, board3d: { ...STEPPE_LOOK.board3d, grass: (x, y) => y < 20 ? 1 : grassAt(x, y) } });
  update();
  const tufts = at();
  expect(grass.mesh.isEnabled()).toBe(true);
  expect(tufts.length).toBeGreaterThan(200);
  for (const [x, y] of tufts) {
    expect(x).toBeGreaterThan(10);
    expect(x > 30 && x < 36 && y > 10 && y < 16).toBe(false);
    expect(Math.hypot(x - 40, y - 30)).toBeGreaterThan(4);
  }
  setBoardLook({ ...STEPPE_LOOK, board3d: { ...STEPPE_LOOK.board3d, grass: () => 0 } });
  update();
  expect(grass.mesh.isEnabled()).toBe(false);
});

it("gives way to food and is off when the quality tier drops it", () => {
  const { board, grass, update, at } = scene();
  setBoardLook({ ...STEPPE_LOOK, board3d: { ...STEPPE_LOOK.board3d, grass: () => 1 } });
  update();
  const before = at(), [x, y] = before[0]!;
  board.food = board.food.slice();
  board.food[Math.floor(y) * W + Math.floor(x)] = 3;
  update();
  expect(at().some(([tx, ty]) => tx === x && ty === y)).toBe(false);
  board.food = new Uint32Array(W * H);
  update();
  expect(at()).toEqual(before);
  grass.on = false;
  update();
  expect(grass.mesh.isEnabled()).toBe(false);
});

it("is not drawn from so far that a tuft is a speck like an ant or a seed", () => {
  const { grass, update } = scene();
  setBoardLook({ ...STEPPE_LOOK, board3d: { ...STEPPE_LOOK.board3d, grass: () => 1 } });
  const shown = (tilePx: number) => { update(tilePx); return grass.mesh.isEnabled(); };
  // The whole board: 2 to 4 CSS px a tile on a phone or at 1280 wide, 6.5 for two colonies at 1920.
  expect([2, 4, 6.5, 30, 4].map(shown)).toEqual([false, false, true, true, false]);
});
