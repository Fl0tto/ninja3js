import * as THREE from 'three/webgpu';
import { texture, uniform } from 'three/tsl';

type TSLNode = any;

/** Where mist may be, on a grid in the world: a dungeon's floors without its walls. */
export interface MistBarrierGrid {
  /** `columns * rows` values, X fastest from `minX`/`minZ`: 255 is open, 0 is solid. */
  open: Uint8Array;
  columns: number;
  rows: number;
  minX: number;
  minZ: number;
  width: number;
  depth: number;
}

/** An axis-aligned box on the ground plan, world metres. */
export interface MistBox { minX: number; minZ: number; maxX: number; maxZ: number }

/**
 * Walls for the mist: it neither stands in them nor is pushed through them, whatever their shape.
 * Everything beyond the grid is solid. `set()` swaps the plan without rebuilding a shader.
 */
export class MistBarrier {
  private map: THREE.DataTexture;
  private readonly mapNode: TSLNode;
  private readonly origin = uniform(new THREE.Vector2());
  private readonly extent = uniform(new THREE.Vector2(1, 1));

  constructor(grid: MistBarrierGrid) {
    this.map = this.make(grid);
    this.mapNode = texture(this.map);
    this.place(grid);
  }

  set(grid: MistBarrierGrid): void {
    const old = this.map;
    this.map = this.make(grid);
    this.mapNode.value = this.map;
    this.place(grid);
    old.dispose();
  }

  /** 1 where mist may be at a world X/Z, 0 in a wall. */
  open(worldXZ: TSLNode): TSLNode {
    const uv = worldXZ.sub(this.origin).div(this.extent);
    const inside = uv.x.greaterThan(0).and(uv.x.lessThan(1)).and(uv.y.greaterThan(0)).and(uv.y.lessThan(1));
    return inside.select(this.mapNode.sample(uv.clamp(0, 1)).level(0).r, 0);
  }

  dispose(): void {
    this.map.dispose();
  }

  private place(grid: MistBarrierGrid): void {
    this.origin.value.set(grid.minX, grid.minZ);
    this.extent.value.set(grid.width, grid.depth);
  }

  private make(grid: MistBarrierGrid): THREE.DataTexture {
    if (grid.open.length !== grid.columns * grid.rows) throw new Error(`Mist barrier: expected ${grid.columns * grid.rows} values, got ${grid.open.length}.`);
    const map = new THREE.DataTexture(Uint8Array.from(grid.open), grid.columns, grid.rows, THREE.RedFormat, THREE.UnsignedByteType);
    map.name = 'ninja3js mist barrier';
    map.magFilter = map.minFilter = THREE.LinearFilter;
    map.unpackAlignment = 1;
    map.needsUpdate = true;
    return map;
  }
}

/**
 * A plan from boxes: open on the floors, solid in the walls and wherever there is no floor. The mist
 * reaches `skin` metres into what it touches, so no bare strip shows along a wall.
 */
export function mistBarrierGrid(floors: readonly MistBox[], walls: readonly MistBox[], cell = 0.2, skin = 0.3): MistBarrierGrid {
  const minX = Math.min(...floors.map((b) => b.minX)) - 1;
  const minZ = Math.min(...floors.map((b) => b.minZ)) - 1;
  const columns = Math.max(1, Math.ceil((Math.max(...floors.map((b) => b.maxX)) + 1 - minX) / cell));
  const rows = Math.max(1, Math.ceil((Math.max(...floors.map((b) => b.maxZ)) + 1 - minZ) / cell));
  const open = new Uint8Array(columns * rows);
  const fill = (box: MistBox, grow: number, value: number): void => {
    // A thin wall keeps at least half its thickness, or the mist would leak through it.
    const growX = Math.max(grow, -(box.maxX - box.minX) / 4);
    const growZ = Math.max(grow, -(box.maxZ - box.minZ) / 4);
    const x0 = Math.max(0, Math.round((box.minX - growX - minX) / cell));
    const x1 = Math.min(columns, Math.round((box.maxX + growX - minX) / cell));
    const z0 = Math.max(0, Math.round((box.minZ - growZ - minZ) / cell));
    const z1 = Math.min(rows, Math.round((box.maxZ + growZ - minZ) / cell));
    for (let z = z0; z < z1; z++) open.fill(value, z * columns + x0, z * columns + Math.max(x0, x1));
  };
  for (const floor of floors) fill(floor, skin, 255);
  for (const wall of walls) fill(wall, -skin, 0);
  return { open, columns, rows, minX, minZ, width: columns * cell, depth: rows * cell };
}
