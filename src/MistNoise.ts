import * as THREE from 'three/webgpu';
import { vec2 } from 'three/tsl';

type TSLNode = any;

/** A ground position turned by a fixed angle: layers of a tiling noise turned against each other hide its repeats. */
export function turned(at: TSLNode, radians: number): TSLNode {
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  return vec2(at.x.mul(c).sub(at.y.mul(s)), at.x.mul(s).add(at.y.mul(c)));
}

const BILLOW_SIZE = 128;
const WISP_SIZE = 40;
let billows: THREE.DataTexture | null = null;
let wisps: THREE.Data3DTexture | null = null;
let rolls: THREE.DataTexture | null = null;

/** Deterministic hash of a lattice cell, 0..1. */
function hash(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440662683) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Tileable rounded blobs (inverted Worley): 1 at a puff's heart, 0 between puffs. A null w is a flat 2D slice. */
function puffs(u: number, v: number, w: number | null, cells: number, seed: number): number {
  const x = u * cells;
  const y = v * cells;
  const z = (w ?? 0) * cells;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  const cz = Math.floor(z);
  const reach = w === null ? 0 : 1;
  let nearest = 1;
  for (let k = -reach; k <= reach; k++) {
    for (let j = -1; j <= 1; j++) {
      for (let i = -1; i <= 1; i++) {
        const wx = (cx + i + cells) % cells;
        const wy = (cy + j + cells) % cells;
        const wz = (cz + k + cells) % cells;
        const dx = cx + i + hash(wx, wy, wz, seed) - x;
        const dy = cy + j + hash(wx, wy, wz, seed + 57) - y;
        const dz = w === null ? 0 : cz + k + hash(wx, wy, wz, seed + 113) - z;
        nearest = Math.min(nearest, dx * dx + dy * dy + dz * dz);
      }
    }
  }
  return 1 - nearest;
}

/** Stretches the values to the full byte range. */
function toBytes(values: Float32Array): Uint8Array<ArrayBuffer> {
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return Uint8Array.from(values, (value) => Math.round(((value - low) / (high - low)) * 255));
}

function finish<T extends THREE.DataTexture | THREE.Data3DTexture>(map: T, name: string): T {
  map.name = name;
  map.format = THREE.RedFormat;
  map.type = THREE.UnsignedByteType;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.magFilter = map.minFilter = THREE.LinearFilter;
  map.unpackAlignment = 1;
  map.needsUpdate = true;
  return map;
}

/** Broad rounded puffs that raise the mist's ceiling; four of the largest per tile. Built once and shared. */
export function mistBillowTexture(): THREE.DataTexture {
  if (billows) return billows;
  const values = new Float32Array(BILLOW_SIZE ** 2);
  for (let i = 0; i < values.length; i++) {
    const u = (i % BILLOW_SIZE) / BILLOW_SIZE;
    const v = Math.floor(i / BILLOW_SIZE) / BILLOW_SIZE;
    values[i] = puffs(u, v, null, 4, 1) * 0.6 + puffs(u, v, null, 8, 2) * 0.28 + puffs(u, v, null, 16, 3) * 0.12;
  }
  return (billows = finish(new THREE.DataTexture(toBytes(values), BILLOW_SIZE, BILLOW_SIZE), 'ninja3js mist billows'));
}

/** The finer 3D noise that frays the edges; four of the largest wisps per tile. Built once and shared. */
export function mistWispTexture(): THREE.Data3DTexture {
  if (wisps) return wisps;
  const values = new Float32Array(WISP_SIZE ** 3);
  for (let i = 0; i < values.length; i++) {
    const u = (i % WISP_SIZE) / WISP_SIZE;
    const v = (Math.floor(i / WISP_SIZE) % WISP_SIZE) / WISP_SIZE;
    const w = Math.floor(i / WISP_SIZE ** 2) / WISP_SIZE;
    values[i] = puffs(u, v, w, 4, 4) * 0.65 + puffs(u, v, w, 8, 5) * 0.35;
  }
  const map = finish(new THREE.Data3DTexture(toBytes(values), WISP_SIZE, WISP_SIZE, WISP_SIZE), 'ninja3js mist wisps');
  map.wrapR = THREE.RepeatWrapping;
  return (wisps = map);
}

/** Tileable smooth value noise, 0..1. */
function swell(u: number, v: number, cells: number, seed: number): number {
  const x = u * cells;
  const y = v * cells;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  const ease = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
  const at = (i: number, j: number): number => hash((((cx + i) % cells) + cells) % cells, (((cy + j) % cells) + cells) % cells, 0, seed);
  const fx = ease(x - cx);
  const fy = ease(y - cy);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(at(0, 0), at(1, 0), fx), THREE.MathUtils.lerp(at(0, 1), at(1, 1), fx), fy);
}

/**
 * Soft drifting masses without the creases between puffs: smooth noise bent by more smooth noise,
 * so it folds and trails like settled fog. Built once and shared.
 */
export function mistRollTexture(): THREE.DataTexture {
  if (rolls) return rolls;
  const values = new Float32Array(BILLOW_SIZE ** 2);
  for (let i = 0; i < values.length; i++) {
    const u = (i % BILLOW_SIZE) / BILLOW_SIZE;
    const v = Math.floor(i / BILLOW_SIZE) / BILLOW_SIZE;
    const bentU = u + (swell(u, v, 4, 11) - 0.5) * 0.22;
    const bentV = v + (swell(u, v, 4, 12) - 0.5) * 0.22;
    values[i] = swell(bentU, bentV, 4, 13) * 0.6 + swell(bentU, bentV, 8, 14) * 0.27 + swell(bentU, bentV, 16, 15) * 0.13;
  }
  return (rolls = finish(new THREE.DataTexture(toBytes(values), BILLOW_SIZE, BILLOW_SIZE), 'ninja3js mist rolls'));
}
