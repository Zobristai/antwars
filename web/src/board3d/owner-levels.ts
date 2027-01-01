/**
 * How the 3D ground's territory textures (ground.ts) tell owners apart, shared with a board look's ground code
 * (board-look.ts) and free of Babylon, so the HUD's look can read it without loading the board.
 */

/**
 * Each colony's level in the territory textures' red channel, index = colony id. Colonies 0 and 1 hold
 * the ends; colonies 2 and 3, only in a four-colony match, sit halfway between those and a
 * neutral tile's NEUTRAL_LEVEL. The ground samples tile centres, so a level is never blended with another.
 */
export const COLONY_LEVEL = [255, 0, 64, 192] as const;
export const NEUTRAL_LEVEL = 128;

/**
 * How far inside its colony's land a tile's depth is told apart, in tiles: the territory textures' alpha runs from 0 on
 * neutral ground to 1 this many tiles in from the nearest tile of another owner, so a look can deepen held land's edge.
 */
export const OWNED_DEPTH_TILES = 4;

/**
 * GLSL statements for a function of a territory sample `s`: return `c2` or `c3` on a tile of colony 2 or 3 (its level
 * within half a level step). A four-colony ground runs them ahead of its two-colony choice of colony 0 or 1.
 */
export function laterColonies(c2: string, c3: string): string {
  return `  float awLevel = s.r * 255.0;
  if (abs(awLevel - ${COLONY_LEVEL[2].toFixed(1)}) < 32.0) return ${c2};
  if (abs(awLevel - ${COLONY_LEVEL[3].toFixed(1)}) < 32.0) return ${c3};
`;
}
