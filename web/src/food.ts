/**
 * Food on the board: every tile holding food shows a pile of crumbs,
 * more crumbs and a larger pile for more food, so a viewer sees patches shrink
 * as ants carry them off and regrow, and the food a corpse leaves on its tile.
 *
 * Food is leaf green with the ants' dark outline: amber and cyan are the
 * colonies' colours, and the outline keeps a crumb readable on any ground.
 * Piles are drawn beneath the corpses and ants, from the board at the earlier
 * bracketing message, so a death's food appears in the frame its corpse does.
 * Sizes are CSS px with a floor, so a phone's whole-board view still shows them.
 */

export const FOOD = 0x9ccc4a;
export const FOOD_SHADE = 0x3d5a1c;

/** A pile shows one crumb per food, up to this many; past it the pile grows instead. */
export const MAX_CRUMBS = 7;

/** Crumbs drawn for a tile holding amount food. */
export function pileCrumbs(amount: number): number {
  return Math.max(0, Math.min(MAX_CRUMBS, amount));
}

/** Extra scale for a pile past MAX_CRUMBS food, up to 1.5x. */
export function pileGrowth(amount: number): number {
  return amount <= MAX_CRUMBS ? 1 : Math.min(1.5, Math.sqrt(amount / MAX_CRUMBS));
}

/** On-screen crumb radius in CSS px at tilePx CSS px per tile: a ninth of a tile, kept between 1.6 and 4 px. */
export function crumbRadiusPx(tilePx: number): number {
  return Math.min(4, Math.max(1.6, tilePx * 0.11));
}

/** A small stable hash of a tile index, 0..1, for each pile's offset and turn. */
function tileHash(tile: number, salt: number): number {
  let h = Math.imul(tile ^ (salt * 0x9e3779b9), 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

export interface Pile {
  tile: number;
  /** Pile centre in tiles: the tile's centre, nudged a little per tile so a patch does not read as a grid. */
  x: number;
  y: number;
  crumbs: number;
  growth: number;
  rotation: number;
}

/** One pile per tile holding food, in tile order. */
export function foodPiles(food: ArrayLike<number>, mapW: number): Pile[] {
  const piles: Pile[] = [];
  for (let tile = 0; tile < food.length; tile++) {
    const amount = food[tile]!;
    if (amount <= 0) continue;
    piles.push({
      tile,
      x: (tile % mapW) + 0.5 + (tileHash(tile, 1) - 0.5) * 0.3,
      y: Math.floor(tile / mapW) + 0.5 + (tileHash(tile, 2) - 0.5) * 0.3,
      crumbs: pileCrumbs(amount),
      growth: pileGrowth(amount),
      rotation: tileHash(tile, 3) * Math.PI * 2,
    });
  }
  return piles;
}
