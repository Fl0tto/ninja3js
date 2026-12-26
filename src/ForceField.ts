import * as THREE from 'three/webgpu';
import { Fn, If, Loop, dot, float, instanceIndex, instancedArray, int, ivec2, max, mix, smoothstep, textureLoad, textureStore, uniform, uvec2, vec2, vec4 } from 'three/tsl';
import { sampleField } from './MistMarch';
import { mistBillowTexture } from './MistNoise';

type TSLNode = any;

/** Most forces one step takes; a bullet is one, a blade one to a few dozen, depending on its length and speed. */
export const FORCE_CAPACITY = 128;
/** Seconds over which a shove plays out. */
export const SHOVE_TIME = 0.09;
/** Shoves slower than this, in cells per second, are over. */
const STILL = 0.05;

/** One force swept along a line, in metres from the window's centre (x along X, y along Z). */
export interface FieldForce {
  ax: number; ay: number; bx: number; by: number;
  /** Radius at each end; a force passing above the mist has a smaller one there, or none. */
  ra: number; rb: number;
  /** Metres the mist is moved. */
  shoveX: number; shoveY: number;
  /** Metres the mist is moved away from the line, to both sides. */
  part: number;
  /** Air velocity left behind, m/s, and the speed at which it circles the line. */
  airX: number; airY: number; swirl: number;
  /** Share of the mist that is scattered for good, 0..1. */
  clear: number;
  /** How torn the edge is, 0..1. */
  ragged: number;
}

/**
 * Turns a list of forces into two textures the solver reads: how fast mist is being shoved, which
 * outlives the force for a moment, and what the force does to the air this step. Evaluating the list
 * once per cell keeps the solver's cost the same however many forces there are.
 */
export class ForceField {
  /** This step's air: RG velocity in cells per second times weight, B weight, A share of mist scattered. */
  readonly air: THREE.StorageTexture;
  /** Fastest shove in the field, cells per second. */
  peak = 0;
  private readonly shove: [THREE.StorageTexture, THREE.StorageTexture];
  private readonly gather: TSLNode[];
  private readonly list: TSLNode = instancedArray(FORCE_CAPACITY * 4, 'vec4');
  private readonly uCount = uniform(0);
  private readonly uKeep = uniform(0);
  private readonly uRate = uniform(0);
  private readonly uScroll = uniform(new THREE.Vector2());
  private readonly uOrigin = uniform(new THREE.Vector2());
  private index = 0;
  private count = 0;
  private strongest = 0;
  private clean = false;
  private readonly cells: number;

  constructor(private readonly renderer: THREE.WebGPURenderer, private readonly resolution: number, private readonly width: number, private readonly height: number) {
    this.cells = resolution / Math.min(width, height);
    const make = (name: string): THREE.StorageTexture => {
      const map = new THREE.StorageTexture(resolution, resolution);
      map.name = name;
      map.format = THREE.RGBAFormat;
      map.type = THREE.HalfFloatType;
      map.generateMipmaps = false;
      return map;
    };
    this.air = make('Mist forces: air');
    this.shove = [make('Mist forces: shove A'), make('Mist forces: shove B')];
    this.gather = [this.build(this.shove[0], this.shove[1]), this.build(this.shove[1], this.shove[0])];
  }

  /** The current shove in cells per second: R across each cell's right edge, G across its upper edge. */
  get shoveTexture(): THREE.StorageTexture {
    return this.shove[this.index]!;
  }

  /** Index of the current shove texture, for kernels built once per texture. */
  get shoveIndex(): number {
    return this.index;
  }

  get shoveTextures(): readonly [THREE.StorageTexture, THREE.StorageTexture] {
    return this.shove;
  }

  /** The window's centre in the world, which anchors the torn edges. */
  setOrigin(x: number, z: number): void {
    this.uOrigin.value.set(x, z);
  }

  /** Queues a force for the next step. Returns false when the list is full. */
  add(f: FieldForce): boolean {
    if (this.count >= FORCE_CAPACITY) return false;
    const data = this.list.value.array as Float32Array;
    data.set([f.ax, f.ay, f.bx, f.by, f.shoveX, f.shoveY, f.airX, f.airY, f.ra, f.rb, f.part, f.swirl, f.clear, f.ragged, f.airX || f.airY || f.swirl ? 1 : 0, 0], this.count * 16);
    this.count += 1;
    this.strongest = Math.max(this.strongest, Math.hypot(f.shoveX, f.shoveY) + Math.abs(f.part));
    return true;
  }

  /** Runs the pass when there is anything to do; returns how many dispatches that took. */
  update(dt: number, scroll: THREE.Vector2): number {
    const keep = Math.exp(-dt / SHOVE_TIME);
    // The shoves of all steps together add up to the metres asked for, whatever the step length.
    const rate = (1 - keep) / dt;
    this.peak = Math.max(this.peak * keep, this.strongest * rate * this.cells);
    const still = this.count === 0 && this.peak < STILL;
    if (still && this.clean) return 0;
    if (still) this.peak = 0;
    this.uKeep.value = still ? 0 : keep;
    this.uRate.value = rate;
    this.uCount.value = this.count;
    this.uScroll.value.copy(scroll);
    if (this.count > 0) this.list.value.needsUpdate = true;
    this.renderer.compute(this.gather[this.index]!);
    this.index = 1 - this.index;
    this.clean = still;
    this.count = 0;
    this.strongest = 0;
    return 1;
  }

  dispose(): void {
    for (const map of [this.air, ...this.shove]) map.dispose();
    this.list.value.dispose?.();
  }

  private build(read: THREE.StorageTexture, write: THREE.StorageTexture): TSLNode {
    const n = this.resolution;
    return Fn(() => {
      const cell = uvec2(instanceIndex.mod(n), instanceIndex.div(n));
      const from = ivec2(int(cell.x).add(int(this.uScroll.x)), int(cell.y).add(int(this.uScroll.y))).toVar() as TSLNode;
      const kept = from.x.greaterThanEqual(0).and(from.x.lessThan(n)).and(from.y.greaterThanEqual(0)).and(from.y.lessThan(n)).select(this.uKeep, float(0));
      const shove = (textureLoad(read, ivec2(from.x.max(0).min(n - 1), from.y.max(0).min(n - 1))) as TSLNode).xy.mul(kept).toVar();
      const toCells = vec2(n / this.width, n / this.height);
      const at = vec2(cell).add(0.5).div(n).sub(0.5).mul(vec2(this.width, this.height)).toVar() as TSLNode;
      const world = at.add(this.uOrigin);
      const torn = sampleField(mistBillowTexture(), world.mul(0.31)).r.mul(0.6).add(sampleField(mistBillowTexture(), (vec2(world.y, world.x) as TSLNode).mul(0.83)).r.mul(0.4)).sub(0.5).toVar();
      const air = vec2(0).toVar();
      const weight = float(0).toVar();
      const clear = float(0).toVar();
      Loop({ start: 0, end: int(this.uCount), type: 'int' }, ({ i }: any) => {
        const slot = i.mul(4);
        const line = this.list.element(slot).toVar();
        const drive = this.list.element(slot.add(1)).toVar();
        const shape = this.list.element(slot.add(2)).toVar();
        const extra = this.list.element(slot.add(3)).toVar();
        const along = line.zw.sub(line.xy).toVar();
        // Where a point lies in the force: XY outward from the line, Z influence, W how far from the centre line.
        const reach = (point: TSLNode): TSLNode => {
          const t = dot(point.sub(line.xy), along).div(dot(along, along).max(0.000001)).clamp(0, 1);
          const radius = mix(shape.x, shape.y, t).toVar();
          const offset = point.sub(line.xy).sub(along.mul(t)).toVar();
          const distance = offset.length().toVar();
          const influence = radius.greaterThan(0.001).select(float(1).sub(smoothstep(0.35, 1, distance.div(radius.max(0.001)).add(torn.mul(extra.y)))), 0);
          return vec4(offset.div(distance.add(0.0001)), influence, distance.div(radius.max(0.001).mul(0.3)).min(1)).toVar();
        };
        const here = reach(at);
        // A shove is measured on the cell's right and upper edge, so mist right on the line parts to both sides.
        const right = reach(at.add(vec2(0.5 * this.width / n, 0)));
        const upper = reach(at.add(vec2(0, 0.5 * this.height / n)));
        const push = vec2(
          drive.x.add(right.x.mul(shape.z)).mul(right.z),
          drive.y.add(upper.y.mul(shape.z)).mul(upper.z),
        ).mul(this.uRate).mul(toCells).toVar();
        // The strongest shove wins rather than adding up, so a thing that stays put keeps its strength.
        shove.x.assign(push.x.abs().greaterThan(shove.x.abs()).select(push.x, shove.x));
        shove.y.assign(push.y.abs().greaterThan(shove.y.abs()).select(push.y, shove.y));
        If(here.z.greaterThan(0), () => {
          const circling = vec2(here.y.negate(), here.x).mul(shape.w).mul(here.w);
          air.addAssign(drive.zw.add(circling).mul(toCells).mul(here.z).mul(extra.z));
          weight.addAssign(here.z.mul(extra.z));
          clear.assign(max(clear, extra.x.mul(here.z)));
        });
      });
      const share = weight.max(1);
      textureStore(write, cell, vec4(shove, 0, 1)).toWriteOnly();
      textureStore(this.air, cell, vec4(air.div(share), weight.div(share), clear)).toWriteOnly();
    })().compute(n * n).setName('Gather mist forces');
  }
}
