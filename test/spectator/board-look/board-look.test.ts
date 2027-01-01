/**
 * The board-look hook (board-look.ts, set by the spectator HUD): with no look set the board keeps its plain code,
 * a set look replaces it, and clearing the look gives the plain code back. NullEngine compiles
 * no GLSL: the served build's captures are the pixel proof.
 */
import { afterEach, describe, expect, it } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { Scene } from "@babylonjs/core/scene.js";
import { boardLook, setBoardLook, type BoardLook } from "../../../web/src/board-look.ts";
import { Ground } from "../../../web/src/board3d/ground.ts";

const LOOK: BoardLook = {
  id: 7,
  board3d: {
    soil: (_x, _y, out) => { out[0] = 1; out[1] = 0; out[2] = 0; },
    ground: (point, current) => `${current}/* look ${point} */`,
    grass: () => 0,
    rock: [1, 1, 1],
    light: { direction: [0, -1, 0], key: [1, 1, 1], keyIntensity: 1, fill: [1, 1, 1], fillGround: [0, 0, 0], fillIntensity: 1, shadowDarkness: 0.5, contrast: 1, saturation: 0, vignetteWeight: 1 },
  },
};

afterEach(() => setBoardLook(null));

describe("board look", () => {
  it("is unset until the HUD sets it, and unset again when it clears", () => {
    expect(boardLook()).toBeNull();
    setBoardLook(LOOK);
    expect(boardLook()).toBe(LOOK);
    setBoardLook(null);
    expect(boardLook()).toBeNull();
  });

  it("leaves the 3D ground's shader code Current's without a look, and gives it back when the look clears", () => {
    const ground = new Ground(new Scene(new NullEngine()), 32, 24);
    const current = ground.plugin.getCustomCode("fragment")!;
    setBoardLook(LOOK);
    expect(ground.plugin.getCustomCode("fragment")).toEqual({
      CUSTOM_FRAGMENT_DEFINITIONS: `${current.CUSTOM_FRAGMENT_DEFINITIONS}/* look definitions */`,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `${current.CUSTOM_FRAGMENT_UPDATE_DIFFUSE}/* look diffuse */`,
      CUSTOM_FRAGMENT_BEFORE_LIGHTS: current.CUSTOM_FRAGMENT_BEFORE_LIGHTS,
      CUSTOM_FRAGMENT_BEFORE_FOG: `${current.CUSTOM_FRAGMENT_BEFORE_FOG}/* look beforeFog */`,
    });
    setBoardLook(null);
    expect(ground.plugin.getCustomCode("fragment")).toEqual(current);
  });

  it("changes the 3D ground's shader define with the look, so a switch builds a new shader", () => {
    const ground = new Ground(new Scene(new NullEngine()), 32, 24);
    const defines: Record<string, unknown> = {};
    ground.plugin.prepareDefines(defines as never);
    expect(defines).toMatchObject({ AW_GROUND: true, AW_LOOK: 0 });
    setBoardLook(LOOK);
    ground.plugin.prepareDefines(defines as never);
    expect(defines.AW_LOOK).toBe(7);
    ground.relook();
    setBoardLook(null);
    ground.relook();
    ground.plugin.prepareDefines(defines as never);
    expect(defines.AW_LOOK).toBe(0);
  });
});
