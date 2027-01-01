/**
 * The 3D board's ants (from the earlier Babylon.js prototype's ants, its second style,
 * the look of its hero still): code-built 3D meshes drawn with thin instances (one
 * draw per colony, plus one per colony for corpses). Body: a plated gaster in the colony colour, pale
 * chitin waist, thorax and head with dark eyes, dark tapering legs, thin antennae, all from spheres and
 * tubes built here and shaded per pixel (AntPlugin); no image or model files. The walk cycle runs in the vertex shader (a material plugin): legs in
 * two alternating tripods swing about their hips and lift on the forward stroke, the gaster
 * sways and the antennae sweep, with each ant's phase advanced by the distance it actually
 * moved, so feet keep pace with the ground. Squad ants are tinted toward their agent's hue at all
 * times and free ants stay plain; the roster's hovered squad has a ring under each of its ants and
 * every other ant is dimmed. A flyer has the worker's body with pale wings, in
 * herds of their own by wing pose: folded on its back when grounded or locked out, raised and swept
 * back when flying, spread to the sides when hovering. An airborne flyer is drawn above the ground,
 * legs still, over a soft shadow where it actually is; every body on the ground stands on the same
 * shadow, so it sits on the earth at every quality tier.
 */
import { BoundingInfo } from "@babylonjs/core/Culling/boundingInfo.js";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer.js";
import { Color3 } from "@babylonjs/core/Maths/math.color.js";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { CreateSphere } from "@babylonjs/core/Meshes/Builders/sphereBuilder.js";
import { CreateTorus } from "@babylonjs/core/Meshes/Builders/torusBuilder.js";
import { CreateTube } from "@babylonjs/core/Meshes/Builders/tubeBuilder.js";
import { Mesh } from "@babylonjs/core/Meshes/mesh.js";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData.js";
import "@babylonjs/core/Meshes/thinInstanceMesh.js";
import type { Material } from "@babylonjs/core/Materials/material.js";
import type { MaterialDefines } from "@babylonjs/core/Materials/materialDefines.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { CORPSE_FADE_MS, type Frame } from "../buffer.ts";
import { DIM_TINT, FALLEN_TINT, NO_FALLEN, NO_HUES, SOLDIER_SCALE } from "../ants.ts";
import { FOOD, FOOD_SHADE } from "../food.ts";
import { Bites } from "../bite.ts";
import { AIR_LIFT_3D_TILES, FlightPoses } from "../flyer-lift.ts";
import { flyerOf } from "../flyer-state.ts";
import type { Ground } from "./ground.ts";

const HIP_Y = 0.17;
/** Radians of leg swing either side of rest. */
const SWING = 0.42;

/** Eight triangles shaded as one rounded seed: enough for a green crumb at phone size, without
 * the sphere builder's 144 triangles per crumb. Shared by piles and carried food. */
export function buildCrumbGeometry(radius = 1, x = 0, y = 0): VertexData {
  const vertices = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]];
  const faces = [[0, 2, 3], [0, 3, 4], [0, 4, 5], [0, 5, 2], [1, 3, 2], [1, 4, 3], [1, 5, 4], [1, 2, 5]];
  const positions: number[] = [], indices: number[] = [], normals: number[] = [];
  for (const face of faces) for (const index of face) {
    const v = vertices[index]!;
    indices.push(indices.length);
    positions.push(v[0]! * radius + x, v[1]! * radius + y, v[2]! * radius);
    // Each corner's normal points straight out of it, so the eight faces shade as one rounded seed.
    normals.push(v[0]!, v[1]!, v[2]!);
  }
  const vd = new VertexData();
  vd.positions = positions; vd.indices = indices; vd.normals = normals;
  return vd;
}

/** Each ring of the soft shadow: its radius as a fraction of the whole, and its darkness there. */
const SHADOW_RINGS = [[0.42, 1], [0.72, 0.5], [1, 0]] as const;
const SHADOW_SIDES = 14;

/**
 * The soft shadow every body stands on, for a body one unit long, flat on y 0: an oval a little wider than its feet and
 * jaws, darkest under the middle and fading to nothing, as the sky's light does under a low body.
 */
function buildShadowGeometry(): VertexData {
  const positions = [0, 0, 0], normals = [0, 1, 0], colors = [1, 1, 1, 1], indices: number[] = [];
  SHADOW_RINGS.forEach(([radius, dark], ring) => {
    for (let i = 0; i < SHADOW_SIDES; i++) {
      const angle = (i / SHADOW_SIDES) * 2 * Math.PI;
      positions.push(Math.cos(angle) * radius * 0.72, 0, Math.sin(angle) * radius * 0.54);
      normals.push(0, 1, 0);
      colors.push(1, 1, 1, dark);
      const here = 1 + ring * SHADOW_SIDES + i, next = 1 + ring * SHADOW_SIDES + (i + 1) % SHADOW_SIDES;
      if (ring === 0) indices.push(0, next, here);
      else indices.push(here - SHADOW_SIDES, next, here, here - SHADOW_SIDES, next - SHADOW_SIDES, next);
    }
  });
  const vd = new VertexData();
  vd.positions = positions; vd.indices = indices; vd.normals = normals; vd.colors = colors;
  (vd as unknown as { aLeg: number[] }).aLeg = new Array((positions.length / 3) * 2).fill(0);
  return vd;
}

/** Where the gaster's plates start behind the waist, and each plate's length, in ant lengths (buildAntGeometry's gaster). */
const PLATES_FROM = -0.06, PLATE = 0.106;

/**
 * An ant's surface, drawn per pixel over its vertex colours so it costs no triangles: the gaster's overlapping plates,
 * two dark eyes, legs darker toward the foot, and a darker contour that keeps one ant apart from the next in a crowd.
 */
const SURFACE = `
if (vAnt.w > -5.5) {
  float part = vAnt.w;
  if (abs(part - 2.0) < 0.25) {
    // Each plate's hind edge bows back along the spine, and its shade falls on the next.
    float plate = (${PLATES_FROM.toFixed(3)} - vAnt.x + 1.3 * vAnt.z * vAnt.z) / ${PLATE.toFixed(3)};
    float along = fract(plate);
    // A seam thinner than a pixel fades out instead of shimmering.
    float px = fwidth(plate);
    float seam = smoothstep(0.84 - px, 0.93, along) * clamp(0.35 / px, 0.0, 1.0);
    baseColor.rgb *= mix(1.18, 0.8, along * along) * (1.0 - 0.5 * seam);
  } else if (abs(part - 5.0) < 0.25) {
    vec3 eye = vec3(vAnt.x - 0.305, (vAnt.y - 0.235) * 0.8, abs(vAnt.z) - vEye) / 0.034;
    baseColor.rgb = mix(vec3(0.05, 0.04, 0.035), baseColor.rgb, smoothstep(0.75, 1.1, length(eye)));
  } else if (abs(abs(part) - 1.0) < 0.25) {
    baseColor.rgb *= mix(1.15, 0.6, smoothstep(0.08, 0.34, abs(vAnt.z)));
  }
  float facing = max(dot(viewDirectionW, normalW), 0.0);
  baseColor.rgb *= mix(0.34, 1.0, smoothstep(0.05, 0.62, facing));
}`;

/** The ants' shared surface, and for the herds the walk, bite and wing cycles; a queen stands still on her nest (walks false). */
export class AntPlugin extends MaterialPluginBase {
  private readonly walks: boolean;
  constructor(material: Material, walks = true) {
    super(material, "AntwarAnt", 200, { AW_ANT: false, AW_WALK: false });
    this.walks = walks;
    this._enable(true);
  }
  override prepareDefines(defines: MaterialDefines): void {
    defines.AW_ANT = true;
    defines.AW_WALK = this.walks;
  }
  override getClassName(): string {
    return "AntwarAntPlugin";
  }
  override getAttributes(attributes: string[]): void {
    attributes.push("aLeg");
    if (this.walks) attributes.push("aWalk", "aBite", "aHead", "aWing");
  }
  override getUniforms() {
    return { ubo: [] };
  }
  override getCustomCode(shaderType: string): { [pointName: string]: string } | null {
    if (shaderType !== "vertex") return {
      CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef AW_ANT
varying vec4 vAnt;
varying float vEye;
#endif`,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `
#ifdef AW_ANT${SURFACE}
#endif`,
    };
    return {
      CUSTOM_VERTEX_DEFINITIONS: `
#ifdef AW_ANT
attribute vec2 aLeg;
// The point on the resting ant and its part tag; the eyes' distance from the head's middle.
varying vec4 vAnt;
varying float vEye;
#endif
#ifdef AW_WALK
attribute float aWalk;
attribute float aBite;
attribute vec2 aHead;
attribute float aWing;
#endif`,
      CUSTOM_VERTEX_UPDATE_POSITION: `
#ifdef AW_ANT
vAnt = vec4(position, aLeg.x);
vEye = aLeg.y;
#endif
#ifdef AW_WALK
if (abs(aLeg.x) > 0.5 && abs(aLeg.x) < 1.5) {
  float ph = aWalk + (aLeg.x > 0.0 ? 0.0 : 3.14159265);
  float sw = sin(ph) * ${SWING.toFixed(3)};
  vec3 hip = vec3(aLeg.y, ${HIP_Y.toFixed(3)}, 0.0);
  vec3 p = positionUpdated - hip;
  float reach = length(p.xz);
  float c = cos(sw);
  float s = sin(sw);
  p.xz = vec2(c * p.x - s * p.z, s * p.x + c * p.z);
  p.y += max(0.0, cos(ph)) * 0.09 * reach / 0.35;
  positionUpdated = p + hip;
}
// The gaster swings against the stride and lifts slightly, the antennae sweep, and the whole
// body bobs twice per stride. aLeg.x codes the part: 2 gaster, 3 antenna.
if (abs(aLeg.x - 2.0) < 0.25) {
  float g = sin(aWalk * 0.5) * 0.16;
  vec3 piv = vec3(-0.05, 0.17, 0.0);
  vec3 q = positionUpdated - piv;
  float c2 = cos(g);
  float s2 = sin(g);
  q.xz = vec2(c2 * q.x - s2 * q.z, s2 * q.x + c2 * q.z);
  q.y += sin(aWalk) * 0.02 * (-q.x / 0.45);
  positionUpdated = q + piv;
} else if (abs(aLeg.x - 3.0) < 0.25) {
  float reach = max(0.0, positionUpdated.x - 0.33);
  positionUpdated.z += sin(aWalk * 0.7 + aLeg.y * 9.0) * reach * 0.45;
  positionUpdated.y += cos(aWalk * 0.9 + aLeg.y * 7.0) * reach * 0.25;
}
// Tag 4: a mandible, hinged at its root. aLeg.y is the signed hinge z.
if (abs(aLeg.x - 4.0) < 0.25) {
  float jaw = sign(aLeg.y) * aBite * 0.5;
  float cj = cos(jaw), sj = sin(jaw);
  vec3 pivot = vec3(0.34, 0.2, aLeg.y);
  vec3 qj = positionUpdated - pivot;
  qj.xz = vec2(cj * qj.x - sj * qj.z, sj * qj.x + cj * qj.z);
  positionUpdated = qj + pivot;
  normalUpdated.xz = vec2(cj * normalUpdated.x - sj * normalUpdated.z, sj * normalUpdated.x + cj * normalUpdated.z);
}
// Negative tag -6 is a wing; its sign of z is stored in aLeg.y.
if (aLeg.x == -6.0) {
  float angle = aWing * aLeg.y;
  float c = cos(angle), s = sin(angle);
  vec2 root = vec2(0.34, 0.03 * aLeg.y);
  vec2 q = positionUpdated.yz - root;
  positionUpdated.yz = root + vec2(c*q.x + s*q.y, -s*q.x + c*q.y);
  normalUpdated.yz = vec2(c*normalUpdated.y + s*normalUpdated.z, -s*normalUpdated.y + c*normalUpdated.z);
}
// Only head, mandibles and antennae move relative to the capped body lean.
if (aLeg.x >= 3.0) { positionUpdated.x += aHead.x; positionUpdated.z += aHead.y; }
positionUpdated.y += abs(sin(aWalk)) * 0.018;
#endif`,
    };
  }
}

interface Part {
  mesh: Mesh;
  color: [number, number, number];
  leg: [number, number];
}

/** Shared tessellation for workers, soldiers and corpses: 752 triangles per ant at every tier. */
export const LITE_SEGMENTS = 4;
export const LITE_TUBE_SEGMENTS = 3;

/**
 * A flyer's wings: folded flat along its back on the ground, raised and swept back in flight, spread out to the sides
 * while hovering, so each state has its own outline from any camera angle.
 */
export type WingPose = "folded" | "swept" | "spread";

/** Per pose, fore- and hindwing: [length, width, angle out from the body's rear axis, rise above level], in ant lengths and radians. */
const WINGS: Record<WingPose, readonly (readonly [number, number, number, number])[]> = {
  folded: [[0.55, 0.17, 0.1, 0.06], [0.42, 0.13, 0.18, 0.06]],
  swept: [[0.55, 0.17, 0.45, 0.3], [0.42, 0.13, 0.6, 0.25]],
  spread: [[0.55, 0.17, 1.7, 0.15], [0.42, 0.13, 1.25, 0.15]],
};
const WING_COLOR: [number, number, number] = [0.9, 0.95, 1];

/** A leg's radius at the hip, the knee and the foot, in ant lengths. */
const LEG_RADII = [0.028, 0.023, 0.011];

/** Draws an ellipsoid gaster, rx its half-length, out to a blunt point behind: each ring scaled, its normals with it. */
function taperGaster(mesh: Mesh, rx: number): void {
  const p = mesh.getVerticesData(VertexBuffer.PositionKind)!, n = mesh.getVerticesData(VertexBuffer.NormalKind)!;
  for (let i = 0; i < p.length; i += 3) {
    const t = p[i]! / rx, k = 1 - 0.16 * (1 - t) * (1 - t) * 0.5 - 0.06 * t;
    const dk = (0.16 * (1 - t) - 0.06) / rx;
    const ny = n[i + 1]! / k, nz = n[i + 2]! / k, nx = n[i]! - dk * (p[i + 1]! * ny + p[i + 2]! * nz);
    const l = Math.hypot(nx, ny, nz);
    p[i + 1]! *= k; p[i + 2]! *= k;
    n[i] = nx / l; n[i + 1] = ny / l; n[i + 2] = nz / l;
  }
  mesh.updateVerticesData(VertexBuffer.PositionKind, p);
  mesh.updateVerticesData(VertexBuffer.NormalKind, n);
}

/**
 * One ant along +x, one unit long, feet at y 0: vertex colours, and per-vertex part tags in aLeg.
 * wings: a flyer's wings in that pose, rooted on the thorax; null for a worker or soldier.
 */
export function buildAntGeometry(scene: Scene, accent: readonly number[], dull: boolean, segments = 10, soldier = false, tubeSegments = soldier ? LITE_TUBE_SEGMENTS : 5, wings: WingPose | null = null): VertexData {
  const parts: Part[] = [];
  const chitin: [number, number, number] = [0.86, 0.81, 0.73];
  const chitinShade: [number, number, number] = [0.62, 0.57, 0.5];
  const ell = (name: string, x: number, y: number, rx: number, ry: number, rz: number, color: [number, number, number], tag = 0, eye = 0, rings = segments) => {
    const m = CreateSphere(name, { diameterX: rx * 2, diameterY: ry * 2, diameterZ: rz * 2, segments: rings }, scene);
    m.position.set(x, y, 0);
    parts.push({ mesh: m, color, leg: [tag, eye] });
  };
  const a = (k: number): [number, number, number] => [accent[0]! * k, accent[1]! * k, accent[2]! * k];
  // Proportions follow web/src/ants.ts's drawing (abdomen, waist, thorax, head along the body axis).
  const body = soldier ? a(0.75) : chitin;
  ell("abdomen", -0.2925, 0.2, 0.2125, 0.15, 0.168, a(0.8), 2);
  taperGaster(parts[0]!.mesh, 0.2125);
  // The waist's two small parts take half the rings of the large ones.
  ell("petiole", -0.065, 0.165, 0.032, 0.055, 0.036, chitinShade, 0, 0, segments >> 1);
  ell("propodeum", 0.01, 0.18, 0.075, 0.068, 0.058, body, 0, 0, segments >> 1);
  ell("thorax", 0.115, 0.195, 0.09, 0.085, 0.08, body);
  ell("head", 0.27, 0.2, soldier ? 0.14 : 0.1, 0.085, soldier ? 0.15 : 0.095, soldier ? a(1) : chitin, 5, soldier ? 0.118 : 0.072);
  for (const side of [-1, 1]) {
    const hinge = soldier ? 0.12 : 0.055;
    const jaw = CreateTube("mandible", { path: [new Vector3(0.34, 0.2, side * hinge), new Vector3(0.48, 0.2, side * (soldier ? 0.13 : 0.075)), new Vector3(0.55, 0.2, side * 0.015)], radius: soldier ? 0.032 : 0.022, tessellation: tubeSegments }, scene);
    parts.push({ mesh: jaw, color: chitin, leg: [4, side * hinge] });
  }
  // Antennae: two-segment tubes forward from the head.
  for (const side of [-1, 1]) {
    const t = CreateTube("antenna", { path: [new Vector3(0.33, 0.24, side * 0.04), new Vector3(0.43, 0.3, side * 0.1), new Vector3(0.53, 0.24, side * 0.17)], radius: 0.014, tessellation: tubeSegments }, scene);
    parts.push({ mesh: t, color: chitinShade, leg: [3, side * 0.5] });
  }
  // Legs: three a side from the thorax; tripods L1 R2 L3 against R1 L2 R3.
  const tucked = wings === "swept" || wings === "spread";
  const hips = [0.13, 0.07, 0.01];
  // Dark legs in the colony's shade stand out on the pale soil.
  const legColor: [number, number, number] = [0.3 + 0.22 * accent[0]!, 0.23 + 0.22 * accent[1]!, 0.18 + 0.22 * accent[2]!];
  hips.forEach((hx, i) => {
    for (const side of [-1, 1]) {
      const group = (i % 2 === 0 ? 1 : -1) * side;
      const knee = new Vector3(hx + (1 - i) * (tucked ? 0.06 : 0.12), 0.3, side * (tucked ? 0.11 : 0.2));
      const foot = new Vector3(hx + (1 - i) * (tucked ? 0.12 : 0.26), tucked ? 0.14 : 0, side * (tucked ? 0.14 : 0.36));
      const t = CreateTube("leg", { path: [new Vector3(hx, HIP_Y, side * 0.04), knee, foot], radiusFunction: (point) => LEG_RADII[point]!, tessellation: tubeSegments, cap: Mesh.CAP_END }, scene);
      parts.push({ mesh: t, color: legColor, leg: [tucked ? 0 : group, hx] });
    }
  });
  // Wings: thin ellipsoids from a root on the thorax, long axis a, flat face up as near as a allows.
  if (wings) for (const side of [-1, 1]) for (const [length, width, out, rise] of WINGS[wings]) {
    const m = CreateSphere("wing", { diameterX: length, diameterY: 0.012, diameterZ: width, segments }, scene);
    const a = new Vector3(-Math.cos(rise) * Math.cos(out), Math.sin(rise), side * Math.cos(rise) * Math.sin(out));
    const b = new Vector3(0, 1, 0).subtract(a.scale(a.y)).normalize();
    const c = Vector3.Cross(a, b);
    const t = new Vector3(0.06, 0.34, side * 0.03).add(a.scale(length / 2));
    m.bakeTransformIntoVertices(Matrix.FromValues(a.x, a.y, a.z, 0, b.x, b.y, b.z, 0, c.x, c.y, c.z, 0, t.x, t.y, t.z, 1));
    parts.push({ mesh: m, color: WING_COLOR, leg: [-6, side] });
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const colors: number[] = [];
  const legs: number[] = [];
  for (const p of parts) {
    p.mesh.bakeCurrentTransformIntoVertices();
    const vd = VertexData.ExtractFromMesh(p.mesh);
    const base = positions.length / 3;
    const pos = vd.positions!;
    for (let i = 0; i < pos.length; i++) positions.push(pos[i]!);
    for (let i = 0; i < vd.normals!.length; i++) normals.push(vd.normals![i]!);
    for (const ix of vd.indices!) indices.push(ix + base);
    let [r, g, b] = p.color;
    if (dull) {
      const k = 0.45;
      [r, g, b] = [r * k + 0.55 * 0.3, g * k + 0.52 * 0.3, b * k + 0.47 * 0.3];
    }
    for (let i = 0; i < pos.length / 3; i++) {
      colors.push(r, g, b, 1);
      legs.push(p.leg[0], p.leg[1]);
    }
    p.mesh.dispose();
  }
  const out = new VertexData();
  out.positions = positions;
  out.normals = normals;
  out.indices = indices;
  out.colors = colors;
  (out as unknown as { aLeg: number[] }).aLeg = legs;
  return out;
}

class Herd {
  readonly mesh: Mesh;
  matrices = new Float32Array(0);
  walk = new Float32Array(0);
  bite = new Float32Array(0);
  wing = new Float32Array(0);
  head = new Float32Array(0);
  /** Per-instance RGBA multiplied into the vertex colour (Babylon's built-in thin-instance "color" buffer). */
  color: Float32Array | null = null;
  capacity = 0;
  private readonly tinted: boolean;
  /** Whether its bodies walk, bite and beat wings (AntPlugin); a shadow does not, so it uploads none of that. */
  private readonly posed: boolean;

  constructor(scene: Scene, name: string, vd: VertexData, material: StandardMaterial, mapW: number, mapH: number, tinted = false, posed = true) {
    this.tinted = tinted;
    this.posed = posed;
    this.mesh = new Mesh(name, scene);
    vd.applyToMesh(this.mesh, false);
    const leg = (vd as unknown as { aLeg: number[] }).aLeg;
    this.mesh.setVerticesBuffer(new VertexBuffer(scene.getEngine(), new Float32Array(leg), "aLeg", false, false, 2));
    this.mesh.material = material;
    this.mesh.isPickable = false;
    this.ensure(256);
    this.mesh.thinInstanceCount = 0;
    // An empty thin-instance mesh draws its source geometry without instancing instead.
    this.mesh.setEnabled(false);
    this.mesh.alwaysSelectAsActiveMesh = true;
    this.mesh.setBoundingInfo(new BoundingInfo(new Vector3(-8, -4, -8), new Vector3(mapW + 8, 4, mapH + 8)));
    this.mesh.doNotSyncBoundingInfo = true;
  }

  ensure(n: number) {
    if (n <= this.capacity) return;
    const cap = Math.max(n, this.capacity * 2);
    const m = new Float32Array(cap * 16);
    m.set(this.matrices);
    const w = new Float32Array(cap);
    w.set(this.walk);
    const b = new Float32Array(cap);
    b.set(this.bite);
    this.matrices = m;
    this.walk = w;
    this.bite = b;
    this.wing = new Float32Array(cap);
    const head = new Float32Array(cap * 2); head.set(this.head); this.head = head;
    this.capacity = cap;
    this.mesh.thinInstanceSetBuffer("matrix", this.matrices, 16, false);
    if (this.posed) {
      this.mesh.thinInstanceSetBuffer("aWalk", this.walk, 1, false);
      this.mesh.thinInstanceSetBuffer("aWing", this.wing, 1, false);
      this.mesh.thinInstanceSetBuffer("aBite", this.bite, 1, false);
      this.mesh.thinInstanceSetBuffer("aHead", this.head, 2, false);
    }
    if (this.tinted) {
      const c = new Float32Array(cap * 4).fill(1);
      if (this.color) c.set(this.color);
      this.color = c;
      this.mesh.thinInstanceSetBuffer("color", this.color, 4, false);
    }
  }

  commit(n: number) {
    this.mesh.thinInstanceCount = n;
    if (n > 0) {
      this.mesh.thinInstanceBufferUpdated("matrix");
      if (this.posed) {
        this.mesh.thinInstanceBufferUpdated("aWalk");
        this.mesh.thinInstanceBufferUpdated("aBite");
        this.mesh.thinInstanceBufferUpdated("aWing");
        this.mesh.thinInstanceBufferUpdated("aHead");
      }
      if (this.color) this.mesh.thinInstanceBufferUpdated("color");
    }
    // Keep the layer's isVisible switch independent of whether there is anything to draw.
    this.mesh.setEnabled(n > 0);
  }
}

/** Row-major Babylon matrix: scale L, optional flip onto the back, yaw a, then translate. */
export function writeMatrix(m: Float32Array, o: number, L: number, a: number, x: number, y: number, z: number, flip: boolean) {
  const c = Math.cos(a) * L;
  const s = Math.sin(a) * L;
  const f = flip ? -1 : 1;
  m[o] = c;
  m[o + 1] = 0;
  m[o + 2] = -s;
  m[o + 3] = 0;
  m[o + 4] = 0;
  m[o + 5] = L * f;
  m[o + 6] = 0;
  m[o + 7] = 0;
  m[o + 8] = s * f;
  m[o + 9] = 0;
  m[o + 10] = c * f;
  m[o + 11] = 0;
  m[o + 12] = x;
  m[o + 13] = y;
  m[o + 14] = z;
  m[o + 15] = 1;
}

/** The ant mesh's horizontal half-extent per unit length (buildAntGeometry: mandibles to 0.55, feet to 0.36 aside). */
const BODY_REACH = 0.55;

export class Ants3D {
  private live: Herd[];
  private soldiers: Herd[];
  private crumbs: Herd;
  private dead: Herd[];
  /** Live workers then soldiers, one herd per colony each: index colony + caste * colonies. */
  private readonly herds: Herd[];
  /** Flyers by wing pose and colony: landed (grounded or locked out), flying, hovering, each one herd per colony. */
  private readonly flyers: Herd[];
  private readonly flight = new FlightPoses();
  /** Each ant's drawn height above the relief (ground.heightAt) where it is above it: a nest mound's rise plus any flight lift. */
  private readonly drawnLifts = new Map<number, number>();
  /** herds then flyers, indexed by each ant's group. */
  private readonly bodies: Herd[];
  /** A soft shadow on the ground under each airborne flyer, where the ant actually is. */
  private readonly shadows: Herd;
  /** The same soft shadow under every body on the ground, corpses included; no shadow map, so every quality tier has it. */
  private readonly contacts: Herd;
  private groups = new Uint8Array(0);
  private readonly counts: Uint32Array;
  private readonly at: Uint32Array;
  private readonly corpseCounts: Uint32Array;
  private readonly corpseAt: Uint32Array;
  /** Rings under the highlighted squad's ants (one thin-instanced torus, unlit, tinted per instance). */
  private rings: Herd;
  /** Per ant id: last position (tiles) and walk phase. */
  private gait = new Map<number, { x: number; y: number; ph: number; seen: number }>();
  private stamp = 0;
  private readonly bites = new Bites();
  /** Where an ant biting a queen aims: her emblem ring's radius in tiles where she stands on screen (Bites.queenRing). */
  set queenRing(ring: Bites["queenRing"]) { this.bites.queenRing = ring; }
  private readonly ground: Ground;
  /** Ant length in tiles. */
  lengthTiles: number;

  /** colonyRgb: one colour per colony of the match, index = colony id. */
  constructor(scene: Scene, ground: Ground, lengthTiles: number, colonyRgb: readonly (readonly number[])[], segments = 10) {
    this.ground = ground;
    this.lengthTiles = lengthTiles;
    const colonies = colonyRgb.length;
    // Workers and soldiers, then flyers in three wing poses: five herds per colony.
    this.counts = new Uint32Array(5 * colonies);
    this.at = new Uint32Array(5 * colonies);
    this.corpseCounts = new Uint32Array(colonies);
    this.corpseAt = new Uint32Array(colonies);
    const mk = (name: string, specular: number) => {
      const m = new StandardMaterial(name, scene);
      m.diffuseColor = new Color3(1, 1, 1);
      m.specularColor = new Color3(specular, specular, specular);
      m.specularPower = 56;
      return m;
    };
    const liveMat = mk("ant", 0.55);
    new AntPlugin(liveMat);
    // A tighter, brighter chitin highlight.
    liveMat.specularPower = 60;
    liveMat.specularColor = new Color3(0.6, 0.57, 0.52);
    const deadMat = mk("corpse", 0.1);
    new AntPlugin(deadMat);
    deadMat.emissiveColor = new Color3(0.12, 0.1, 0.08);
    deadMat.transparencyMode = StandardMaterial.MATERIAL_ALPHABLEND;
    deadMat.disableDepthWrite = true;
    const W = ground.mapW;
    const H = ground.mapH;
    this.live = colonyRgb.map((rgb, c) => new Herd(scene, `ants${c}`, buildAntGeometry(scene, rgb, false, Math.min(segments, LITE_SEGMENTS), false, LITE_TUBE_SEGMENTS), liveMat, W, H, true));
    this.soldiers = colonyRgb.map((rgb, c) => new Herd(scene, `soldiers${c}`, buildAntGeometry(scene, rgb, false, Math.min(segments, LITE_SEGMENTS), true), liveMat, W, H, true));
    this.herds = [...this.live, ...this.soldiers];
    // A flyer's caste is worker: the worker body, with wings.
    this.flyers = (["folded", "swept", "spread"] as const).flatMap((wings) => colonyRgb.map((_, c) =>
      new Herd(scene, `flyers-${wings === "folded" ? "landed" : wings === "swept" ? "flying" : "hovering"}${c}`,
        buildAntGeometry(scene, colonyRgb[c]!, false, Math.min(segments, LITE_SEGMENTS), false, LITE_TUBE_SEGMENTS, wings), liveMat, W, H, true)));
    this.bodies = [...this.herds, ...this.flyers];
    const shadowMat = new StandardMaterial("soft-shadow", scene);
    shadowMat.disableLighting = true;
    shadowMat.diffuseColor = new Color3(0, 0, 0);
    // Shaded earth, not black: where a crowd's shadows overlap they settle at this colour.
    shadowMat.emissiveColor = new Color3(0.19, 0.145, 0.1);
    shadowMat.alpha = 0.8;
    shadowMat.zOffset = -1;
    shadowMat.disableDepthWrite = true;
    shadowMat.backFaceCulling = false;
    const soft = buildShadowGeometry();
    this.shadows = new Herd(scene, "flyer-shadows", soft, shadowMat, W, H, false, false);
    this.contacts = new Herd(scene, "contact-shadows", soft, shadowMat, W, H, true, false);
    // Drawn before the see-through corpses, rings and sparks, whatever the camera's side.
    for (const { mesh } of [this.shadows, this.contacts]) { mesh.hasVertexAlpha = true; mesh.alphaIndex = 0; }
    // One batched faceted green crumb, held in front of a worker's head; soldiers never carry.
    const cvd = buildCrumbGeometry(0.16, 0.48, 0.24);
    cvd.colors = new Array((cvd.positions!.length / 3) * 4).fill(1);
    (cvd as unknown as { aLeg: number[] }).aLeg = new Array((cvd.positions!.length / 3) * 2).fill(0);
    const crumbMat = mk("carried-food", 0.15);
    crumbMat.diffuseColor = Color3.FromHexString(`#${FOOD.toString(16).padStart(6, "0")}`);
    crumbMat.emissiveColor = Color3.FromHexString(`#${FOOD_SHADE.toString(16).padStart(6, "0")}`);
    this.crumbs = new Herd(scene, "carried-food", cvd, crumbMat, W, H, true);
    const ringMat = new StandardMaterial("ring", scene);
    ringMat.disableLighting = true;
    // Unlit standard material: colour = clamp(emissive) * vertex colour * instance colour, so emissive must be 1.
    ringMat.diffuseColor = new Color3(0, 0, 0);
    ringMat.emissiveColor = new Color3(1, 1, 1);
    ringMat.alpha = 0.9;
    ringMat.zOffset = -1; // beat the ground's relief, not the ants
    ringMat.disableDepthWrite = true;
    const torus = CreateTorus("ringgeo", { diameter: 1.5, thickness: 0.16, tessellation: 28 }, scene);
    const tvd = VertexData.ExtractFromMesh(torus);
    torus.dispose();
    tvd.colors = new Array((tvd.positions!.length / 3) * 4).fill(1);
    (tvd as unknown as { aLeg: number[] }).aLeg = new Array((tvd.positions!.length / 3) * 2).fill(0);
    this.rings = new Herd(scene, "rings", tvd, ringMat, W, H, true);
    this.dead = colonyRgb.map((rgb, c) => new Herd(scene, `corpses${c}`, buildAntGeometry(scene, rgb, true, Math.min(segments, LITE_SEGMENTS), false, LITE_TUBE_SEGMENTS), deadMat, W, H, true));
    for (const h of this.dead) h.mesh.hasVertexAlpha = true;
  }

  /** All ant meshes, including visible corpses; used by the ants layer toggle. */
  get meshes(): Mesh[] {
    return [...this.live.map((h) => h.mesh), ...this.soldiers.map((h) => h.mesh), ...this.flyers.map((h) => h.mesh), ...this.dead.map((h) => h.mesh)];
  }

  /** Every live ant standing on the ground casts a shadow: workers, soldiers and landed flyers. A flyer in the air has its disc instead; corpses cast none. */
  get casters(): Mesh[] {
    return [...this.herds, ...this.flyers.slice(0, this.live.length)].map((h) => h.mesh);
  }

  setVisible(on: boolean) {
    for (const m of [...this.meshes, this.rings.mesh, this.crumbs.mesh, this.shadows.mesh, this.contacts.mesh]) m.isVisible = on;
  }

  /**
   * Lays a soft shadow at tile x, y under the body size tiles long whose matrix is body's b-th, at its size and turn: on
   * the relief, or a nest mound under any part of it, tilted with it and just clear of it, so a bump under a soldier's
   * wide shadow does not cut it. full: the body's length once grown.
   */
  private layShadow(herd: Herd, k: number, body: Herd, b: number, size: number, x: number, y: number, full = size) {
    const lie = this.ground.lieAt(x, y, full * 0.5), riseX = lie[1]!, riseZ = lie[2]!, o = k * 16, m = herd.matrices;
    // The body's own turn, without a corpse's flip onto its back.
    const c = body.matrices[b * 16]!, s = -body.matrices[b * 16 + 2]!;
    m[o] = c; m[o + 1] = c * riseX - s * riseZ; m[o + 2] = -s; m[o + 3] = 0;
    m[o + 4] = 0; m[o + 5] = size; m[o + 6] = 0; m[o + 7] = 0;
    m[o + 8] = s; m[o + 9] = s * riseX + c * riseZ; m[o + 10] = c; m[o + 11] = 0;
    m[o + 12] = x; m[o + 13] = lie[0]! + 0.05 * size; m[o + 14] = this.ground.mapH - y; m[o + 15] = 1;
  }

  /** highlight: agent whose squad leads and is ringed, every other ant dimmed (-1 none); hues: each agent's hue by index (squads.ts agentHues); fallen: the colonies whose ants are dimmed as fallen. */
  update(frame: Frame, highlight = -1, hues: readonly number[] = NO_HUES, fallen: readonly boolean[] = NO_FALLEN) {
    const L = this.lengthTiles;
    const n = frame.count;
    this.bites.update(frame);
    this.flight.update(frame);
    this.drawnLifts.clear();
    let ringCount = 0;
    const counts = this.counts, colonies = this.live.length;
    counts.fill(0);
    let carrying = 0, airborne = 0;
    if (this.groups.length < n) this.groups = new Uint8Array(Math.max(n, this.groups.length * 2));
    const groups = this.groups;
    for (let i = 0; i < n; i++) {
      // Workers 0..n-1 and soldiers n..2n-1 (colony + n for a soldier); flyers 2n + n per wing pose + colony.
      const flyer = flyerOf(frame, i);
      const wings = flyer === null ? -1 : this.flight.forFlyer(frame.id[i]!, flyer.state).look;
      const group = wings < 0 ? frame.colony[i]! + (frame.caste[i] === 1 ? colonies : 0) : 2 * colonies + wings * colonies + frame.colony[i]!;
      groups[i] = group;
      counts[group]!++;
      if (flyer) airborne++; // upper bound, including landing transitions
      if (frame.caste[i] !== 1 && frame.carrying[i]) carrying++;
      if (highlight >= 0 && frame.agent[i] === highlight) ringCount++;
    }
    this.rings.ensure(ringCount);
    this.crumbs.ensure(carrying);
    this.shadows.ensure(airborne);
    this.contacts.ensure(n + frame.corpses.length);
    const herds = this.bodies;
    for (let i = 0; i < herds.length; i++) herds[i]!.ensure(counts[i]!);
    const at = this.at;
    at.fill(0);
    let r = 0, carried = 0, shade = 0, contact = 0;
    this.stamp++;
    for (let i = 0; i < n; i++) {
      const c = frame.colony[i]!;
      const caste = frame.caste[i] === 1 ? 1 : 0;
      const group = groups[i]!;
      const aloft = group >= 3 * colonies;
      const herd = herds[group]!;
      const k = at[group]!++;
      const size = L * (caste ? SOLDIER_SCALE : 1);
      const x = frame.drawX?.[i] ?? frame.x[i]!;
      const y = frame.drawY?.[i] ?? frame.y[i]!;
      const id = frame.id[i]!;
      let g = this.gait.get(id);
      if (!g) {
        g = { x, y, ph: (id * 2.399) % 6.283, seen: 0 };
        this.gait.set(id, g);
      }
      // About one full stride per 0.55 body lengths travelled.
      g.ph += (Math.hypot(x - g.x, y - g.y) / (size * 0.55)) * 6.283;
      g.x = x;
      g.y = y;
      g.seen = this.stamp;
      const grow = 0.35 + 0.65 * frame.alpha[i]!;
      const pose = this.bites.pose(i, size);
      const position = this.bites.bodyPosition(i, size);
      const drawX = position?.x ?? x, drawY = position?.y ?? y;
      const rotation = pose?.rotation ?? frame.drawRotation?.[i] ?? frame.rotation[i]!;
      // Standing height: the relief, or a nest mound's surface under any part of the body (ground.ts standAt).
      const relief = this.ground.heightAt(drawX, drawY), gy = this.ground.standAt(drawX, drawY, size * grow * BODY_REACH, relief);
      // An airborne flyer is drawn AIR_LIFT_3D_TILES above the ground at its position, legs still, its shadow below.
      const flyer = group >= 2 * colonies ? flyerOf(frame, i) : null;
      const f = flyer && this.flight.forFlyer(id, flyer.state);
      const by = gy + 0.02 + (f ? f.height * (AIR_LIFT_3D_TILES - 0.02) + size * f.bob : 0);
      // Published for the fight effects, which sit on the relief at the contact: the mound's rise and the flight lift.
      const rise = gy - relief;
      const lift = rise + (f && f.height > 0 ? by - gy : 0);
      if (lift > 0) this.drawnLifts.set(id, lift);
      herd.wing[k] = !aloft || !f ? 0 : f.look === 2 ? (f.frame === 0 ? 0 : 0.65) : [0.95, 0, -0.48][f.frame]!;
      writeMatrix(herd.matrices, k * 16, size * grow, rotation, drawX, by, this.ground.mapH - drawY, false);
      herd.walk[k] = aloft ? 0 : g.ph;
      if (f && f.height > 0) this.layShadow(this.shadows, shade++, herd, k, size * grow, frame.x[i]!, frame.y[i]!, size);
      else {
        this.contacts.color![contact * 4 + 3] = 1;
        this.layShadow(this.contacts, contact++, herd, k, size * grow, drawX, drawY, size);
      }
      herd.bite[k] = pose?.jawOpen ?? 0;
      herd.head[k * 2] = (pose?.headOffset ?? 0) / (size * grow);
      herd.head[k * 2 + 1] = -(pose?.headSideOffset ?? 0) / (size * grow);
      const agent = frame.agent[i]!;
      const hue = agent >= 0 ? hues[agent] : undefined;
      const lit = highlight >= 0 && agent === highlight;
      const gone = fallen[c] === true;
      const col = herd.color!;
      // A squad ant is tinted toward its agent's hue at all times, but
      // keeps the body's shading; a free ant stays plain. With a squad highlighted every other ant is dimmed, a squad
      // ant keeping its hue under the dim; a fallen colony's ants are dimmed as fallen whatever is selected.
      for (let ch = 0; ch < 3; ch++) {
        const shift = 16 - 8 * ch;
        const own = hue === undefined ? 1 : 0.35 + 0.95 * (((hue >> shift) & 255) / 255);
        col[k * 4 + ch] = gone ? ((FALLEN_TINT >> shift) & 255) / 255 : highlight < 0 || lit ? own : own * (((DIM_TINT >> shift) & 255) / 255);
      }
      if (!caste && frame.carrying[i]) {
        const crumbX = drawX + Math.cos(rotation) * (pose?.headOffset ?? 0) - Math.sin(rotation) * (pose?.headSideOffset ?? 0);
        const crumbY = drawY + Math.sin(rotation) * (pose?.headOffset ?? 0) + Math.cos(rotation) * (pose?.headSideOffset ?? 0);
        writeMatrix(this.crumbs.matrices, carried * 16, size * grow, rotation, crumbX, by, this.ground.mapH - crumbY, false);
        const crumbColor = this.crumbs.color!;
        const ci = carried * 4, hi = k * 4;
        crumbColor[ci] = col[hi]!;
        crumbColor[ci + 1] = col[hi + 1]!;
        crumbColor[ci + 2] = col[hi + 2]!;
        crumbColor[ci + 3] = 1;
        carried++;
      }
      if (lit) {
        writeMatrix(this.rings.matrices, r * 16, size, 0, drawX, by + 0.08, this.ground.mapH - drawY, false);
        const ringColor = this.rings.color!, ri = r * 4;
        for (let ch = 0; ch < 3; ch++) ringColor[ri + ch] = (hue === undefined ? 1 : ((hue >> (16 - 8 * ch)) & 255) / 255) * 1.35;
        ringColor[ri + 3] = 1;
        r++;
      }
    }
    for (let i = 0; i < herds.length; i++) herds[i]!.commit(counts[i]!);
    this.crumbs.commit(carried);
    this.rings.commit(r);
    this.shadows.commit(shade);
    if (this.stamp % 64 === 0) for (const [id, g] of this.gait) if (this.stamp - g.seen > 64) this.gait.delete(id);

    const cc = this.corpseCounts;
    cc.fill(0);
    for (const k of frame.corpses) if (k.ageMs >= 0 && k.ageMs < CORPSE_FADE_MS) cc[k.colony]!++;
    for (let c = 0; c < colonies; c++) this.dead[c]!.ensure(cc[c]!);
    const ca = this.corpseAt;
    ca.fill(0);
    for (const k of frame.corpses) {
      if (k.ageMs < 0 || k.ageMs >= CORPSE_FADE_MS) continue;
      const herd = this.dead[k.colony]!;
      const j = ca[k.colony]!++;
      const t = k.ageMs / CORPSE_FADE_MS;
      const size = L * (k.caste === 1 ? SOLDIER_SCALE : 1);
      // Stay entirely above the relief for the shared 3000 ms lifetime; fade, never sink.
      const pose = this.bites.corpsePose(k.antId, L);
      const position = this.bites.corpsePosition(k.antId, L);
      const x = position?.x ?? k.x, z = position?.y ?? k.y;
      const y = this.ground.standAt(x, z, size * BODY_REACH) + (pose ? 0.02 : size * 0.36 + 0.05);
      writeMatrix(herd.matrices, j * 16, size, pose?.rotation ?? k.heading, x, y, this.ground.mapH - z, !pose);
      herd.walk[j] = 0; herd.bite[j] = pose?.jawOpen ?? 0;
      herd.head[j * 2] = (pose?.headOffset ?? 0) / size;
      herd.head[j * 2 + 1] = -(pose?.headSideOffset ?? 0) / size;
      const color = herd.color!, ci = j * 4;
      color[ci] = color[ci + 1] = color[ci + 2] = 1;
      color[ci + 3] = 0.9 * (1 - t);
      // The shadow fades with its corpse.
      this.contacts.color![contact * 4 + 3] = 1 - t;
      this.layShadow(this.contacts, contact++, herd, j, size, x, z);
    }
    for (let c = 0; c < colonies; c++) this.dead[c]!.commit(cc[c]!);
    this.contacts.commit(contact);
    this.bites.publishContacts(L, this.drawnLifts);
  }
}
