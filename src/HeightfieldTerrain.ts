import * as THREE from 'three/webgpu';
import { ivec2, mix, texture, textureLoad, uniform } from 'three/tsl';
import type { TerrainHeight } from './TerrainHeight';

/** Heights on a regular world-space grid, row by row: the first row lies on `minZ`, the last on `minZ + depth`. */
export interface HeightGrid {
  /** `columns * rows` world heights in metres, X fastest. */
  heights: ArrayLike<number>;
  columns: number;
  rows: number;
  /** World position of the first sample. */
  minX: number;
  minZ: number;
  /** World distance from the first to the last sample along X and Z, metres. */
  width: number;
  depth: number;
}

/**
 * A `TerrainHeight` read from a height grid, bilinear on the CPU and the GPU alike. Beyond the grid
 * the edge heights continue. `set()` replaces the grid (an edit, a streamed chunk) without
 * rebuilding any shader compiled against it.
 */
export class HeightfieldTerrain implements TerrainHeight {
  /** Counts `set()` calls, so a consumer knows when to read the bounds again. */
  version = 0;
  private grid!: HeightGrid;
  private heights!: Float32Array;
  private range: [number, number] = [0, 0];
  private map: THREE.DataTexture;
  private readonly mapNode: any;
  private readonly origin = uniform(new THREE.Vector2());
  private readonly extent = uniform(new THREE.Vector2(1, 1));
  private readonly cells = uniform(new THREE.Vector2(1, 1));

  constructor(grid: HeightGrid) {
    this.map = this.makeMap(1, 1);
    this.mapNode = texture(this.map);
    this.set(grid);
  }

  /** The lowest and highest height of the whole grid. */
  get bounds(): readonly [number, number] {
    return this.range;
  }

  set(grid: HeightGrid): void {
    const { columns, rows, heights } = grid;
    if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || rows < 2) throw new Error('A height grid needs at least 2 × 2 samples.');
    if (heights.length !== columns * rows) throw new Error(`Height grid: expected ${columns * rows} heights, got ${heights.length}.`);
    if (!(grid.width > 0 && grid.depth > 0)) throw new Error('A height grid needs a positive width and depth.');
    const copy = Float32Array.from(heights);
    let low = Infinity;
    let high = -Infinity;
    for (const height of copy) {
      if (!Number.isFinite(height)) throw new Error('Height grid: every height must be finite.');
      low = Math.min(low, height);
      high = Math.max(high, height);
    }
    this.grid = { ...grid, heights: copy };
    this.heights = copy;
    this.range = [low, high];
    if (this.map.image.width !== columns || this.map.image.height !== rows) {
      const old = this.map;
      this.map = this.makeMap(columns, rows);
      this.mapNode.value = this.map;
      old.dispose();
    }
    (this.map.image.data as Float32Array).set(copy);
    this.map.needsUpdate = true;
    this.origin.value.set(grid.minX, grid.minZ);
    this.extent.value.set(grid.width, grid.depth);
    this.cells.value.set(columns, rows);
    this.version++;
  }

  sample(x: number, z: number): number {
    const { columns, rows, minX, minZ, width, depth } = this.grid;
    const gx = THREE.MathUtils.clamp((x - minX) / width, 0, 1) * (columns - 1);
    const gz = THREE.MathUtils.clamp((z - minZ) / depth, 0, 1) * (rows - 1);
    const x0 = Math.min(Math.floor(gx), columns - 2);
    const z0 = Math.min(Math.floor(gz), rows - 2);
    const at = (i: number, j: number): number => this.heights[(z0 + j) * columns + x0 + i]!;
    const near = THREE.MathUtils.lerp(at(0, 0), at(1, 0), gx - x0);
    const far = THREE.MathUtils.lerp(at(0, 1), at(1, 1), gx - x0);
    return THREE.MathUtils.lerp(near, far, gz - z0);
  }

  node(xz: any): any {
    // Four exact loads blended here: hardware filtering rounds heights to steps of centimetres to
    // half a metre as the terrain gets taller, which would terrace the mist.
    const at = xz.sub(this.origin).div(this.extent).clamp(0, 1).mul(this.cells.sub(1));
    const corner = at.floor().min(this.cells.sub(2));
    const blend = at.sub(corner);
    const load = (x: number, z: number): any => (textureLoad as any)(this.mapNode, ivec2(corner).add(ivec2(x, z))).r;
    return mix(mix(load(0, 0), load(1, 0), blend.x), mix(load(0, 1), load(1, 1), blend.x), blend.y);
  }

  /** The lowest and highest height inside a world rectangle, so a small window on a tall map stays shallow. */
  boundsWithin(minX: number, minZ: number, maxX: number, maxZ: number): readonly [number, number] {
    const { columns, rows, width, depth } = this.grid;
    const column = (x: number): number => THREE.MathUtils.clamp((x - this.grid.minX) / width, 0, 1) * (columns - 1);
    const row = (z: number): number => THREE.MathUtils.clamp((z - this.grid.minZ) / depth, 0, 1) * (rows - 1);
    let low = Infinity;
    let high = -Infinity;
    const endX = Math.ceil(column(maxX));
    const endZ = Math.ceil(row(maxZ));
    for (let j = Math.floor(row(minZ)); j <= endZ; j++) {
      for (let i = Math.floor(column(minX)); i <= endX; i++) {
        const height = this.heights[j * columns + i]!;
        low = Math.min(low, height);
        high = Math.max(high, height);
      }
    }
    return [low, high];
  }

  dispose(): void {
    this.map.dispose();
  }

  private makeMap(columns: number, rows: number): THREE.DataTexture {
    const map = new THREE.DataTexture(new Float32Array(columns * rows), columns, rows, THREE.RedFormat, THREE.FloatType);
    map.name = 'ninja3js heightfield';
    map.magFilter = map.minFilter = THREE.NearestFilter;
    map.needsUpdate = true;
    return map;
  }
}

/** A terrain for `GroundMist` from a grid of world heights. */
export function heightfieldTerrain(grid: HeightGrid): HeightfieldTerrain {
  return new HeightfieldTerrain(grid);
}
