/**
 * The ants' sizes and tints: how long an ant is on the screen, how a selected squad leads and a fallen colony dims.
 * board3d/ants3d.ts draws the ants themselves.
 */
/** Soldier body length relative to a worker (bite.ts, which reaches by it). */
export { SOLDIER_SCALE } from "./bite.ts";

/**
 * On-screen ant length in CSS pixels: about 1.3 tiles, so a column reads as a
 * chain of insects at whole-board view, kept between 10 px (a phone's whole
 * board, where a larger floor merged neighbours into blobs) and 28 px.
 */
export function antLengthPx(tilePx: number): number {
  return Math.min(28, Math.max(10, tilePx * 1.3));
}

/** Every ant outside the selected squad is multiplied by this while a squad is selected, so the squad leads. */
export const DIM_TINT = 0x77706a;
/**
 * A fallen colony's ants (once its last queen dies the board may dim them, through the beat
 * before the result card): multiplied by this, whatever squad is selected.
 */
export const FALLEN_TINT = 0x5a5550;
export const NO_FALLEN: readonly [boolean, boolean] = [false, false];

/** No agent hues known: every ant plain. */
export const NO_HUES: readonly number[] = [];
