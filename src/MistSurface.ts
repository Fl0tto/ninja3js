import * as THREE from 'three/webgpu';
import {
  Break, Discard, Fn, If, Loop, cameraFar, cameraNear, cameraPosition, cameraProjectionMatrixInverse, cameraViewMatrix, cameraWorldMatrix,
  exp, float, instanceIndex, mix, positionGeometry, positionWorld, screenCoordinate, screenUV, smoothstep, texture, texture3D, textureStore,
  uniform, uvec2, varying, vec2, vec3, vec4, viewportLinearDepth,
} from 'three/tsl';
import type { GroundMist } from './GroundMist';
import { mistWindowUv, sampleField, type MistFrame, type MistUniform } from './MistMarch';
import { mistBillowTexture, mistRollTexture, mistWispTexture, turned } from './MistNoise';

type TSLNode = any;

/** What a host's own full-screen pass knows about a pixel; see `MistSurface.compose`. */
export interface MistComposeInputs {
  /** The scene camera's position. In a full-screen quad `cameraPosition` is the quad's own camera. */
  origin: TSLNode;
  /** Unit ray through the pixel, world space. */
  direction: TSLNode;
  /** Metres along that ray to the camera's near plane. */
  near: TSLNode;
  /** Metres along that ray to the opaque scene; very large for the sky. */
  opaqueDistance: TSLNode;
  /** The pixel on the screen, 0..1; `screenUV` when omitted. */
  uv?: TSLNode;
}

export interface MistSurfaceOptions {
  /** Texels per side of the baked height map. */
  resolution?: number;
  /** Quads per side of the displaced grid. */
  segments?: number;
  /** Most march steps a pixel may take; from above most stop well short of it. */
  steps?: number;
  /** false adds no full-screen pass to `group`: the host blends `compose()` into a pass of its own. */
  render?: boolean;
}

/** Metres of mist that count as opaque for `veil()`. */
const REACH = 2.4;

/**
 * Ground mist as one displaced sheet, an alternative to GroundMist's own ray-marched box. A compute
 * pass turns the fluid's density into a height map once per frame; a grid mesh is raised by it, and
 * each pixel marches a few steps from the mesh into the mist. Thin mist is therefore low mist, so
 * wakes are dents with lit walls, and the billows are dragged along by the fluid's own velocity.
 *
 * The mesh is drawn into a buffer of its own that only records where the mist begins; one
 * full-screen pass marches from there and blends over the scene. The mist writes no depth, so other
 * transparent objects are not cut off: give those a higher `renderOrder` than the mist's and
 * multiply their opacity by `veil()`. The camera may dip into the mist.
 *
 *   const mist = new GroundMist(renderer, { render: false });
 *   const surface = new MistSurface(renderer, mist);
 *   scene.add(surface.group);
 *   // per frame, before the scene: mist.update(dt); surface.update(camera);
 */
export class MistSurface {
  readonly group = new THREE.Group();
  /** Mist extinction per metre where it is thick. */
  readonly extinction: MistUniform<number> = uniform(3.2);
  /** Metres over which the mist thickens below its surface. */
  readonly softness: MistUniform<number> = uniform(0.45);
  /** How far the flow drags the detail, seconds of travel. */
  readonly flowTime: MistUniform<number> = uniform(1.8);
  /** How strongly the relief is lit; scales the slope of the surface. */
  readonly bump: MistUniform<number> = uniform(1.1);
  /** 0 is soft rolling masses, 1 crisp round puffs. */
  readonly puffiness: MistUniform<number> = uniform(0.2);
  /** How translucent thin mist is, 0..1: 0 is equally thick everywhere, 1 thins out to a haze. */
  readonly haze: MistUniform<number> = uniform(0.85);
  /** 0 is densest near the ground, 1 near the top, with the mist thinning out below: it floats rather than lies. */
  readonly lift: MistUniform<number> = uniform(0);
  /** Weight of the largest, slowest noise layer, 0..1: whole areas swell and sink. */
  readonly swell: MistUniform<number> = uniform(0.35);
  /** Light thrown up by the ground, which colours low and thin mist. */
  readonly bounce: MistUniform<THREE.Color> = uniform(new THREE.Color(0, 0, 0));
  private readonly frame: MistFrame;
  private readonly bake: TSLNode;
  private readonly map: THREE.StorageTexture;
  private readonly steps: number;
  private readonly sheet: THREE.Mesh;
  private readonly sheetScene = new THREE.Scene();
  /** Distance from the camera to the mist's nearest surface, metres; 0 where there is none. */
  private readonly front: THREE.RenderTarget;
  private readonly size = new THREE.Vector2();
  private readonly clearColor = new THREE.Color();

  constructor(private readonly renderer: THREE.WebGPURenderer, mist: GroundMist, options: MistSurfaceOptions = {}) {
    const frame = (this.frame = mist.frame);
    const resolution = options.resolution ?? 256;
    const segments = options.segments ?? 160;
    this.steps = options.steps ?? 40;
    this.map = new THREE.StorageTexture(resolution, resolution);
    this.map.type = THREE.HalfFloatType;
    this.map.format = THREE.RGBAFormat;
    this.map.magFilter = this.map.minFilter = THREE.LinearFilter;
    this.map.name = 'ninja3js mist height';
    this.bake = this.makeBake(mist.densityNode, mist.velocityNode, resolution);

    // Half floats: without `float32-filterable`, which most phones lack, three cannot bind a 32-bit target (it asks for
    // a filterable one) and the whole frame is refused. Good to a centimetre or two at 20 m.
    this.front = new THREE.RenderTarget(1, 1, { format: THREE.RedFormat, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.front.texture.name = 'ninja3js mist front';
    this.sheet = new THREE.Mesh(new THREE.PlaneGeometry(mist.width, mist.depth, segments, segments).rotateX(-Math.PI / 2), this.makeSheet());
    this.sheet.frustumCulled = false;
    this.sheetScene.add(this.sheet);
    if (options.render ?? true) {
      const pass = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.makePass());
      pass.frustumCulled = false;
      pass.renderOrder = 4;
      this.group.add(pass);
    }
    this.group.name = 'ninja3js mist surface';
  }

  get visible(): boolean {
    return this.group.visible;
  }

  set visible(on: boolean) {
    this.group.visible = on;
  }

  /** Bakes the height map and finds where the mist begins; call after `GroundMist.update()` and before rendering the scene. */
  update(camera: THREE.Camera): void {
    const { renderer, front, size } = this;
    const c = this.frame.worldCenter.value;
    this.sheet.position.set(c.x, 0, c.y);
    renderer.compute(this.bake);
    renderer.getDrawingBufferSize(size);
    if (front.width !== size.x || front.height !== size.y) front.setSize(size.x, size.y);
    const target = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    renderer.setMRT(null);
    const alpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColor as any);
    renderer.setRenderTarget(front);
    renderer.setClearColor(0x000000, 0);
    renderer.render(this.sheetScene, camera);
    renderer.setRenderTarget(target);
    renderer.setMRT(mrt);
    renderer.setClearColor(this.clearColor, alpha);
  }

  /**
   * The share of light (0..1) that gets from a world position to the camera through the mist. A
   * transparent effect drawn after the mist multiplies its opacity by this to sink into it.
   */
  veil(world: TSLNode = positionWorld): TSLNode {
    const taps = 6;
    return Fn(() => {
      const toEye = cameraPosition.sub(world);
      const distance = toEye.length().max(0.001);
      const step = distance.min(REACH).div(taps);
      const optical = float(0).toVar();
      for (let i = 0; i < taps; i++) {
        const at = this.look(world.add(toEye.div(distance).mul(step.mul(i + 0.5))));
        optical.addAssign(at.thickness.mul(step));
      }
      return exp(optical.mul(this.extinction).negate()).mul(this.frame.opacityScale).add(float(1).sub(this.frame.opacityScale));
    })();
  }

  /**
   * The mist in front of a pixel for a host that draws it in a pass of its own (a look pass with its
   * own depth): `vec4(radiance, opacity)`, radiance un-premultiplied, so `mix(colour, mist.rgb, mist.a)`.
   */
  compose(inputs: MistComposeInputs): TSLNode {
    const { frame } = this;
    return Fn(() => {
      const origin = inputs.origin.toVar();
      const direction = inputs.direction.toVar();
      const near = inputs.near.toVar();
      // A little slack: the sheet's straight edges may cross the near plane just before the baked curve does.
      const inside = this.look(origin.add(direction.mul(near))).below.greaterThan(-0.08);
      const start = inside.select(near, (texture(this.front.texture, inputs.uv ?? screenUV) as TSLNode).level(0).r).toVar();
      // The scene behind, or the way out of the box that holds the mist.
      const half = frame.extent.mul(0.5);
      const steer = (d: TSLNode): TSLNode => d.greaterThan(0).select(d.max(0.00001), d.min(-0.00001));
      const exit = (d: TSLNode, from: TSLNode, low: TSLNode, high: TSLNode): TSLNode => d.greaterThan(0).select(high, low).sub(from).div(steer(d));
      const top = frame.heights.w.add(frame.heights.x).add(frame.heights.y.mul(1.1));
      const end = inputs.opaqueDistance
        .min(exit(direction.x, origin.x, frame.worldCenter.x.sub(half.x), frame.worldCenter.x.add(half.x)))
        .min(exit(direction.z, origin.z, frame.worldCenter.y.sub(half.y), frame.worldCenter.y.add(half.y)))
        .min(exit(direction.y, origin.y, frame.heights.z.sub(1), top)).toVar();
      const mist = vec4(0).toVar();
      If(start.greaterThan(0).and(end.greaterThan(start)), () => { mist.assign(this.march(origin, direction, start, end)); });
      return mist;
    })();
  }

  dispose(): void {
    this.map.dispose();
    this.front.dispose();
    this.group.removeFromParent();
    for (const child of [this.sheet, ...(this.group.children as THREE.Mesh[])]) {
      child.geometry.dispose();
      (child.material as THREE.Material).dispose();
    }
  }

  /** The baked map: R mist height, G density, B heat, A ground height above the window's lowest point. */
  private baked(uv: TSLNode): TSLNode {
    return sampleField(this.map, uv.clamp(0, 1));
  }

  /** How far a point lies below the mist's surface, and how thick the mist is there (0..1). */
  private look(point: TSLNode): { below: TSLNode; thickness: TSLNode } {
    const { frame } = this;
    const here = this.baked(mistWindowUv(frame, point.xz)).toVar();
    const height = point.y.sub(frame.heights.z).sub(here.a).sub(frame.heights.x);
    const below = here.r.sub(height).toVar();
    const carried = point.xz.sub(frame.drift);
    const frayed = turned(carried, 0.57);
    const wispAt = vec3(frayed.x, height.mul(1.3), frayed.y).mul(float(0.65).div(frame.billowSize)).sub(vec3(0.011, 0.016, -0.008).mul(frame.churn));
    const wisp = (texture3D(mistWispTexture(), wispAt) as TSLNode).level(float(0)).r;
    const torn = below.sub(float(1).sub(wisp).mul(frame.wisps).mul(0.12));
    const thin = mix(float(1), smoothstep(0, 0.55, here.g).mul(0.9).add(0.1), this.haze);
    // Lifted mist keeps about the same opacity from above: what it loses near the ground it gains at the top.
    const lifted = mix(float(1), smoothstep(0, 0.75, height.div(here.r.max(0.05))).mul(1.8), this.lift);
    return { below, thickness: smoothstep(0, this.softness, torn).mul(thin).mul(lifted).mul(smoothstep(0.02, 0.2, here.r)) };
  }

  /**
   * Marches from `start` to `end` metres along the ray, through as many billows as it crosses. Steps
   * follow the height map: short near the surface, longer deep inside or high above it. Each billow
   * is shaded once, where the ray enters it. Returns `vec4(radiance, opacity)`, un-premultiplied.
   */
  private march(origin: TSLNode, direction: TSLNode, start: TSLNode, end: TSLNode): TSLNode {
    const { frame } = this;
    const noise = screenCoordinate.xy.dot(vec2(0.06711056, 0.00583715)).fract().mul(52.9829189).fract();
    const offset = mix(float(0.5), noise, frame.jitter).toVar();
    const at = start.toVar();
    // Far away a pixel covers more mist, so steps may too.
    const step = start.mul(0.006).add(0.07).toVar();
    const transmittance = float(1).toVar();
    const radiance = vec3(0).toVar();
    const colour = vec3(0).toVar();
    // Above the surface by this much at the sample before; 0 starts the first billow at once.
    const clear = float(0.0001).toVar();
    const seen = float(start).toVar();
    Loop({ start: 0, end: this.steps, type: 'int' }, ({ i }: any) => {
      const reach = step.min(end.sub(at)).toVar();
      If(reach.lessThanEqual(0.0005).or(transmittance.lessThan(0.02)), () => { Break(); });
      // In the open only the way up to the sample is known to be clear, so go no further than that.
      const open = clear.greaterThan(0.0002);
      const here = at.add(reach.mul(open.select(offset.mul(0.5).add(0.5), offset))).toVar();
      const point = origin.add(direction.mul(here)).toVar();
      const look = this.look(point);
      const below = look.below;
      If(below.greaterThan(0), () => {
        If(clear.greaterThan(0), () => {
          // Where the straight line between the two samples meets the surface.
          const back = below.div(below.add(clear)).mul(here.sub(seen));
          const entry = point.sub(direction.mul(back)).toVar();
          colour.assign(this.shade(entry, this.look(entry).below.max(0)));
        });
        const alpha = float(1).sub(exp(look.thickness.mul(reach).mul(this.extinction).negate())).toVar();
        radiance.addAssign(colour.mul(alpha).mul(transmittance));
        transmittance.mulAssign(float(1).sub(alpha));
      });
      clear.assign(below.greaterThan(0).select(float(0), below.negate().max(0.0001)));
      seen.assign(here);
      at.assign(below.greaterThan(0).select(at.add(reach), here));
      const wanted = below.greaterThan(0).select(below.mul(0.35).add(0.07), below.negate().add(0.08)).add(at.mul(0.006));
      // A ray skimming the mist for metres stretches its last steps rather than stopping short.
      step.assign(wanted.max(end.sub(at).div(float(this.steps).sub(float(i)))));
    });
    const opacity = float(1).sub(transmittance).toVar();
    const glow = direction.dot(frame.lightDirection.negate()).max(0).pow(5).mul(frame.glow).mul(float(1).sub(opacity.mul(0.6))).mul(0.5);
    return vec4(radiance.div(opacity.max(0.0001)).add((frame.lightColor as TSLNode).mul(frame.baseTint).mul(glow)), opacity.mul(frame.opacityScale));
  }

  /** The mist's colour where a ray enters it. `depth` metres under the surface the relief fades out. */
  private shade(entry: TSLNode, depth: TSLNode): TSLNode {
    const { frame } = this;
    const uv = mistWindowUv(frame, entry.xz);
    const here = this.baked(uv).toVar();
    const top = (at: TSLNode): TSLNode => { const b = this.baked(at).toVar(); return b.r.mul(this.bump).add(b.a); };
    const reach = float(0.16);
    const dx = vec2(reach.div(frame.extent.x), 0);
    const dz = vec2(0, reach.div(frame.extent.y));
    const slope = vec2(top(uv.add(dx)).sub(top(uv.sub(dx))), top(uv.add(dz)).sub(top(uv.sub(dz)))).div(reach.mul(2));
    const buried = smoothstep(0, 0.4, depth);
    const normal = mix(vec3(slope.x.negate(), 1, slope.y.negate()).normalize(), vec3(0, 1, 0), buried).normalize().toVar();
    const towardSun = frame.lightDirection.negate();
    // Mist scatters light round corners: wrap the sun past the edge and let neighbours shade softly.
    const wrapped = normal.dot(towardSun).mul(0.55).add(0.45).clamp(0, 1);
    const shaded = float(0).toVar();
    for (const metres of [0.25, 0.55, 1.0]) {
      const other = this.baked(uv.add(towardSun.xz.mul(metres).div(frame.extent))).toVar();
      const over = other.r.add(other.a).sub(here.r.add(here.a).add(towardSun.y.mul(metres)));
      shaded.assign(shaded.max(smoothstep(0, 0.4, over)));
    }
    const fullness = smoothstep(0, frame.heights.y, here.r);
    const sunlight = mix(float(0.6), wrapped.mul(wrapped).mul(1.45), frame.relief).mul(float(1).sub(shaded.mul(0.55))).mul(float(1).sub(buried.mul(0.35)));
    const tint = mix(frame.baseTint, frame.hotTint, smoothstep(0.04, 0.5, here.b));
    const sky = frame.ambientColor.mul(fullness.mul(0.4).add(0.6)).mul(normal.y.mul(0.35).add(0.65)).mul(0.66);
    // Low, thin mist sits in the ground's own light.
    const ground = this.bounce.mul(float(1).sub(fullness.mul(0.75))).mul(sunlight.mul(0.6).add(0.4));
    const light = sky.add(frame.lightColor.mul(sunlight.mul(0.62)).mul(fullness.mul(0.35).add(0.65))).add(ground).mul(tint).toVar();
    for (const lamp of frame.pointLights) {
      const delta = lamp.positionRange.xyz.sub(entry);
      const dist = delta.length();
      const falloff = float(1).sub(smoothstep(0, lamp.positionRange.w, dist));
      const facing = normal.dot(delta.div(dist.max(0.001))).mul(0.5).add(0.5);
      light.addAssign(lamp.radiance.mul(falloff.mul(falloff)).div(dist.mul(dist).add(0.35)).mul(facing));
    }
    return light;
  }

  /** Metres along a unit ray to the opaque scene behind this pixel. */
  private opaqueDistance(direction: TSLNode): TSLNode {
    const forward = cameraViewMatrix.mul(vec4(direction, 0)).z.negate().max(0.0001);
    return viewportLinearDepth.mul(cameraFar.sub(cameraNear)).add(cameraNear).div(forward);
  }

  private makeBake(density: TSLNode, velocity: TSLNode, resolution: number): TSLNode {
    const { frame } = this;
    const scale = float(0.25).div(frame.billowSize);
    return Fn(() => {
      const cell = uvec2(instanceIndex.mod(resolution), instanceIndex.div(resolution));
      const uv = vec2(cell).add(0.5).div(resolution);
      const world = uv.sub(0.5).mul(frame.extent).add(frame.worldCenter);
      // A small tent filter hides the solver's cells, which bilinear sampling alone would crease.
      const texel = vec2(frame.cellSize).div(frame.extent);
      const at = (x: number, y: number): TSLNode => density.sample(uv.add(texel.mul(vec2(x, y))).clamp(0, 1)).level(0);
      const field = at(0.6, 0.6).add(at(-0.6, 0.6)).add(at(0.6, -0.6)).add(at(-0.6, -0.6)).mul(0.25).toVar();
      // Two copies of the detail slide along the flow half a cycle apart; each fades out before it jumps back.
      const metres = velocity.sample(uv).level(0).xy.mul(frame.cellSize);
      const flow = metres.div(metres.length().mul(0.45).add(1)).toVar();
      const anchored = world.sub(frame.drift);
      const phase = frame.time.div(this.flowTime);
      const layer = (offset: number): TSLNode => {
        const p = phase.add(offset).fract();
        const xz = anchored.sub(flow.mul(p.sub(0.5)).mul(this.flowTime));
        // Sizes sliding past each other, metres per second at pace 1: that alone keeps still air alive. Each is
        // turned its own way and none is a multiple of another, or the tiles would show as a grid.
        const slide = (x: number, z: number): TSLNode => xz.sub(vec2(x, z).mul(frame.churn));
        const noise = (map: THREE.Texture, at: TSLNode, angle: number, size: number, shift = 0): TSLNode => sampleField(map, turned(at, angle).mul(scale.mul(size)).add(shift)).r;
        const wide = noise(mistRollTexture(), slide(0.17, 0.08), 1.21, 0.31);
        // The middle size is two different cuts of the noise, and a broader one picks which shows where.
        const pick = smoothstep(0.38, 0.62, noise(mistRollTexture(), slide(0.03, -0.05), 2.05, 0.43, 0.2));
        const roll = mix(noise(mistRollTexture(), slide(-0.07, 0.13), 0.38, 1), noise(mistRollTexture(), slide(-0.12, 0.06), 2.52, 0.77, 0.37), pick);
        const puff = noise(mistBillowTexture(), slide(0.1, -0.12), 0.92, 1.63);
        return mix(mix(roll, puff, this.puffiness), wide, this.swell).mul(float(1).sub(p.mul(2).sub(1).abs()));
      };
      const detail = layer(0).add(layer(0.5)).toVar();
      const edge = uv.min(float(1).sub(uv));
      const inside = world.x.greaterThanEqual(frame.boundsMin.x).and(world.x.lessThanEqual(frame.boundsMax.x)).and(world.y.greaterThanEqual(frame.boundsMin.y)).and(world.y.lessThanEqual(frame.boundsMax.y)).select(float(1), float(0));
      const domain = smoothstep(0.01, 0.12, edge.x.min(edge.y)).mul(inside);
      // The detail eats into thin mist first, so a clearing has a ragged rim rather than a plain gradient.
      const filled = field.r.mul(domain).sub(float(1).sub(detail).mul(frame.wisps).mul(0.34)).max(0).toVar();
      // Levels off, so mist swept into a pile gets thicker rather than ever taller.
      const body = float(1).sub(exp(filled.mul(-1.9))).mul(1.08);
      const height = body.mul(float(1).sub(frame.heightLobes.mul(1.3).mul(float(1).sub(detail)))).max(0).mul(frame.heights.y);
      textureStore(this.map, cell, vec4(height, filled, field.g, frame.terrain.node(world).sub(frame.heights.z))).toWriteOnly();
    })().compute(resolution * resolution);
  }

  /** The displaced grid, writing its distance from the camera. */
  private makeSheet(): THREE.MeshBasicNodeMaterial {
    const { frame } = this;
    const material = new THREE.MeshBasicNodeMaterial();
    material.positionNode = Fn(() => {
      const here = this.baked(mistWindowUv(frame, positionGeometry.xz.add(frame.worldCenter)));
      return vec3(positionGeometry.x, here.a.add(frame.heights.z).add(frame.heights.x).add(here.r), positionGeometry.z);
    })();
    material.fragmentNode = Fn(() => {
      // Bare ground is part of the grid too, but no place to start a march.
      Discard(this.baked(mistWindowUv(frame, positionWorld.xz)).r.lessThan(0.03));
      return vec4(positionWorld.sub(cameraPosition).length(), 0, 0, 1);
    })();
    material.fog = false;
    return material;
  }

  /** The full-screen march: from the sheet, or from the near plane where that already lies in the mist. */
  private makePass(): THREE.MeshBasicNodeMaterial {
    const material = new THREE.MeshBasicNodeMaterial();
    const view = cameraProjectionMatrixInverse.mul(vec4(positionGeometry.xy, 0.5, 1)).toVar();
    // On the near plane, so it interpolates exactly.
    const nearPoint = varying(cameraWorldMatrix.mul(vec4(view.xyz.div(view.z.negate()).mul(cameraNear), 1)).xyz) as TSLNode;
    material.vertexNode = vec4(positionGeometry.xy, 0.5, 1) as TSLNode;
    material.fragmentNode = Fn(() => {
      const toNear = nearPoint.sub(cameraPosition).toVar();
      const near = toNear.length().toVar();
      const direction = toNear.div(near).toVar();
      const mist = this.compose({ origin: cameraPosition, direction, near, opaqueDistance: this.opaqueDistance(direction) }).toVar();
      Discard(mist.a.lessThanEqual(0));
      return mist;
    })();
    material.transparent = true;
    material.depthWrite = false;
    material.depthTest = false;
    material.fog = false;
    return material;
  }
}
