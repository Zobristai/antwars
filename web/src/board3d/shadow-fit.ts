/**
 * The key light's shadow map fitted to the ground on screen. One map stretched over the whole board gives an ant a few
 * soft texels, and a depth range as deep as the camera's makes the map's bias longer than an ant is tall, so its shadow
 * starts away from its feet. Fitted to the ground in view, the same map draws a whole shadow that touches the ant and
 * stays sharp however near the camera is.
 */

type Vec = readonly [number, number, number];

/** A box on the ground, in world x and z. */
export interface GroundBox { x0: number; z0: number; x1: number; z1: number }

/** Where the light stands, half the width and height its map covers about it, and the depth it covers in front of it, in world units. */
export interface ShadowFit { position: [number, number, number]; halfWidth: number; halfHeight: number; depth: number }

/** The map's size changes in steps of this ratio, so a zoom redraws shadow edges at a few sizes, not at every frame's own. */
const SIZE_STEP = 2 ** 0.25;
const sized = (half: number) => SIZE_STEP ** Math.ceil(Math.log(half) / Math.log(SIZE_STEP) - 1e-9);

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** The part of the ground in view that lies on the board, pad tiles larger on every side; the whole board where the view shows the sky or none of it. */
export function shadowGround(view: GroundBox | null, mapW: number, mapH: number, pad: number): GroundBox {
  const board = { x0: -pad, z0: -pad, x1: mapW + pad, z1: mapH + pad };
  if (view === null) return board;
  const box = { x0: Math.max(board.x0, view.x0 - pad), z0: Math.max(board.z0, view.z0 - pad), x1: Math.min(board.x1, view.x1 + pad), z1: Math.min(board.z1, view.z1 + pad) };
  return box.x0 < box.x1 && box.z0 < box.z1 ? box : board;
}

/**
 * The smallest stepped map along the light's unit direction that holds everything between heights low and high over the
 * box. Its centre moves by whole texels, so a pan does not make the shadows' edges crawl.
 */
export function fitShadow(direction: Vec, box: GroundBox, low: number, high: number, mapSize: number): ShadowFit {
  // Babylon's light view: right = up x direction, above = direction x right.
  const across = Math.hypot(direction[0], direction[2]);
  const right: Vec = [direction[2] / across, 0, -direction[0] / across];
  const above: Vec = [direction[1] * right[2], direction[2] * right[0] - direction[0] * right[2], -direction[1] * right[0]];
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const x of [box.x0, box.x1]) for (const y of [low, high]) for (const z of [box.z0, box.z1]) {
    [right, above, direction].forEach((axis, i) => {
      const at = dot(axis, [x, y, z]);
      min[i] = Math.min(min[i]!, at);
      max[i] = Math.max(max[i]!, at);
    });
  }
  const halfWidth = sized((max[0]! - min[0]!) / 2), halfHeight = sized((max[1]! - min[1]!) / 2);
  const snap = (middle: number, half: number) => Math.round(middle / (2 * half / mapSize)) * (2 * half / mapSize);
  const a = snap((min[0]! + max[0]!) / 2, halfWidth), b = snap((min[1]! + max[1]!) / 2, halfHeight), c = min[2]!;
  const on = (i: 0 | 1 | 2) => right[i] * a + above[i] * b + direction[i] * c;
  return { position: [on(0), on(1), on(2)], halfWidth, halfHeight, depth: max[2]! - min[2]! };
}
