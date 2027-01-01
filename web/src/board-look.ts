/**
 * The board look the spectator HUD sets while it is mounted (ui/steppe-look.ts). With no look set, the board draws its
 * plain code path: board3d/{ground,rocks,main3d}.ts. A look only colours the ground; water and rocks stay on their exact streamed tiles.
 */

/** An sRGB colour, each channel 0..1. */
export type Rgb = readonly [number, number, number];

export interface BoardLook3d {
  /** The soil's colour at physical tile (x, y), written as board3d/noise.ts soilAt writes it. */
  readonly soil: (x: number, y: number, out: number[]) => void;
  /**
   * The ground plugin's code at each injection point, given Current's code there (board3d/ground.ts) and the match's
   * colony count (2 when omitted, or 4).
   */
  readonly ground: (point: "definitions" | "diffuse" | "beforeFog", current: string, colonies?: number) => string;
  /** How much of the ground at physical tile (x, y) is grass, 0 to 1: where the board stands its tufts (board3d/grass.ts). */
  readonly grass: (x: number, y: number) => number;
  /** The boulders' colour; under a look they also cast shadows. */
  readonly rock: Rgb;
  /** The key and fill lights, the shadows' darkness and the image pass's contrast, saturation and vignette (board3d/main3d.ts). */
  readonly light: {
    /** Which way the key light shines, in world axes (x east, y up, z north); any length. */
    readonly direction: readonly [number, number, number];
    readonly key: Rgb;
    readonly keyIntensity: number;
    readonly fill: Rgb;
    readonly fillGround: Rgb;
    readonly fillIntensity: number;
    readonly shadowDarkness: number;
    readonly contrast: number;
    /** -100 (grey) to 100, 0 leaving colours as they are. */
    readonly saturation: number;
    readonly vignetteWeight: number;
  };
}

export interface BoardLook {
  /** Distinct per look and never 0, which is Current's: the 3D ground shader's define. */
  readonly id: number;
  readonly board3d: BoardLook3d;
}

let current: BoardLook | null = null;

/** Set by the HUD when it mounts and cleared (null) when it unmounts; the board applies it on its next frame. */
export function setBoardLook(look: BoardLook | null): void {
  current = look;
}

export function boardLook(): BoardLook | null {
  return current;
}
