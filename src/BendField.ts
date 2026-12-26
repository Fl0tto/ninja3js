import * as THREE from 'three/webgpu';
import { Fn, If, Loop, exp, float, instanceIndex, int, ivec2, max, mix, smoothstep, textureLoad, textureStore, uniform, uniformArray, uvec2, vec2, vec4 } from 'three/tsl';

type TSLNode = any;

/** Most things that can stand on the plants at once. */
export const PRESS_CAPACITY = 24;
/** A lean above 1 is flat on the ground; the surplus is how long it stays there. */
const LEAN_LIMIT = 1.8;

/**
 * What a mist window's forces do to plants: a map of which way and how far they lean, for a grass
 * shader to read. Shoves (a slash, a stomp, a bullet) lay them over, moving air (a wake, a swirl)
 * leans them along with it, whatever stands on them presses them outward; then they rise again.
 *
 * RG is the lean on X/Z: 1 is flat, up to 1.8 where they stay down for a while. B is how much they
 * rustle, 0..1. GroundMist owns one when built with `bend: true`.
 */
export class BendField {
  /** Seconds in which a lean falls to about a third. */
  readonly recovery = uniform(1.4);
  /** Lean per metre a force moves things. */
  readonly shoveGain = uniform(2.2);
  /** Lean per m/s of moving air, beyond a breath of 0.5 m/s that moves nothing. */
  readonly airGain = uniform(0.13);
  private readonly maps: [THREE.StorageTexture, THREE.StorageTexture];
  private readonly steps: TSLNode[];
  private readonly uDelta = uniform(1 / 60);
  private readonly uScroll = uniform(new THREE.Vector2());
  private readonly uCount = uniform(0);
  /** Two per body: where it is with its reach and weight, and where it was. */
  private readonly presses: TSLNode = uniformArray(Array.from({ length: PRESS_CAPACITY * 2 }, () => new THREE.Vector4()));
  private index = 0;
  private count = 0;

  /** `velocity` and `shove` are texture nodes in cells per second, re-pointed by the owner each step. */
  constructor(
    private readonly renderer: THREE.WebGPURenderer, private readonly resolution: number, private readonly width: number, private readonly depth: number,
    private readonly velocity: TSLNode, private readonly shove: TSLNode,
  ) {
    const make = (name: string): THREE.StorageTexture => {
      const map = new THREE.StorageTexture(resolution, resolution);
      map.name = name;
      map.format = THREE.RGBAFormat;
      map.type = THREE.HalfFloatType;
      map.minFilter = map.magFilter = THREE.LinearFilter;
      map.generateMipmaps = false;
      return map;
    };
    this.maps = [make('Bend map A'), make('Bend map B')];
    this.steps = [this.build(this.maps[0], this.maps[1]), this.build(this.maps[1], this.maps[0])];
  }

  /** The current map; changes every step. */
  get texture(): THREE.StorageTexture {
    return this.maps[this.index]!;
  }

  /** Something stands here for this step, having come from `fromX`/`fromZ`: metres from the window's centre, reach in metres, and how much of its weight is on the ground (0..1). */
  press(x: number, z: number, radius: number, weight = 1, fromX = x, fromZ = z): void {
    if (this.count >= PRESS_CAPACITY || weight <= 0 || Math.abs(x) > this.width / 2 + radius || Math.abs(z) > this.depth / 2 + radius) return;
    const list = this.presses.array as THREE.Vector4[];
    list[this.count * 2]!.set(x, z, Math.max(radius, 0.01), Math.min(weight, 1));
    list[this.count * 2 + 1]!.set(fromX, fromZ, 0, 0);
    this.count++;
  }

  /** The window moved by whole cells. */
  scroll(cells: THREE.Vector2): void {
    this.uScroll.value.add(cells);
  }

  update(dt: number): void {
    this.uDelta.value = dt;
    this.uCount.value = this.count;
    this.renderer.compute(this.steps[this.index]);
    this.index = 1 - this.index;
    this.uScroll.value.set(0, 0);
    this.count = 0;
  }

  dispose(): void {
    for (const map of this.maps) map.dispose();
  }

  private build(read: THREE.StorageTexture, write: THREE.StorageTexture): TSLNode {
    const n = this.resolution;
    const metres = vec2(this.width / n, this.depth / n);
    const limited = (v: TSLNode, most: number): TSLNode => v.mul(float(most).div(v.length().max(most)));
    return Fn(() => {
      const cell = uvec2(instanceIndex.mod(n), instanceIndex.div(n));
      const from = ivec2(int(cell.x).add(int(this.uScroll.x)), int(cell.y).add(int(this.uScroll.y))).toVar() as TSLNode;
      const kept = from.x.greaterThanEqual(0).and(from.x.lessThan(n)).and(from.y.greaterThanEqual(0)).and(from.y.lessThan(n)).select(float(1), float(0));
      const before = (textureLoad(read, ivec2(from.x.max(0).min(n - 1), from.y.max(0).min(n - 1))) as TSLNode).mul(kept).toVar();
      const lean = before.xy.toVar();
      const flow = this.velocity.load(ivec2(cell)).xy.mul(metres).toVar();
      const speed = flow.length().toVar();
      const air = limited(flow.mul(speed.sub(0.5).max(0).div(speed.max(0.001))).mul(this.airGain), 0.85).toVar();
      // Air that would lean them further takes hold at once; otherwise they rise at their own pace.
      const pace = air.length().greaterThan(lean.length()).select(float(8), float(1).div(this.recovery.max(0.05)));
      lean.assign(mix(lean, air, float(1).sub(exp(pace.mul(this.uDelta).negate()))));
      lean.addAssign(this.shove.load(ivec2(cell)).xy.mul(metres).mul(this.uDelta).mul(this.shoveGain));
      const at = vec2(cell).add(0.5).div(n).sub(0.5).mul(vec2(this.width, this.depth)).toVar() as TSLNode;
      Loop({ start: 0, end: int(this.uCount), type: 'int' }, ({ i }: any) => {
        const body = this.presses.element(i.mul(2)).toVar();
        // Swept from where it was, so a fast runner on a slow machine leaves a path and not a row of dots.
        const back = this.presses.element(i.mul(2).add(1)).xy.sub(body.xy).toVar();
        const step = back.length().toVar();
        const along = at.sub(body.xy).dot(back).div(back.dot(back).max(0.000001)).toVar();
        const away = at.sub(body.xy).sub(back.mul(along.clamp(0, 1))).toVar();
        const distance = away.length().toVar();
        // What lies behind the last step was dealt with then; doing it again would comb it backwards.
        If(distance.lessThan(body.z).and(step.lessThan(0.02).or(along.lessThan(1))), () => {
          const weight = float(1).sub(smoothstep(0.35, 1, distance.div(body.z))).mul(body.w) as TSLNode;
          // Parted to both sides, and dragged along under the feet.
          const drag = back.div(step.max(0.0001)).mul(step.mul(20).min(1)).mul(float(1).sub(distance.div(body.z)));
          const toward = away.div(distance.add(0.001)).sub(drag).toVar();
          lean.assign(mix(lean, toward.div(toward.length().max(0.001)).mul(1.15), weight));
        });
      });
      lean.assign(limited(lean, LEAN_LIMIT));
      // Whatever moves them quickly sets them rustling, which dies away on its own.
      const moved = lean.sub(before.xy).length().div(this.uDelta).mul(0.16).min(1);
      const rustle = max(before.z.mul(exp(this.uDelta.mul(-1.9))), moved.mul(kept));
      textureStore(write, cell, vec4(lean, rustle, 1)).toWriteOnly();
    })().compute(n * n).setName('Bend plants');
  }
}
