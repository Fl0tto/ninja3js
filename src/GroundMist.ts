import * as THREE from 'three/webgpu';
import { Fn, cameraFar, cameraNear, cameraPosition, cameraViewMatrix, float, positionWorld, smoothstep, texture, vec4, viewportLinearDepth } from 'three/tsl';
import { BendField } from './BendField';
import { FluidFire, GROUND_VORTEX_COUNT, type FluidBounds } from './FluidFire';
import { createMistFrame, mistMarch, setMistFrameWindow, type MistFrame } from './MistMarch';
import type { MistBarrier } from './MistBarrier';
import { SimulationWindow } from './SimulationWindow';
import { flatTerrain, type TerrainHeight } from './TerrainHeight';

type TSLNode = any;

export interface GroundMistOptions {
  /** Field texture resolution (square). 128 is plenty for a 16 m arena. */
  resolution?: number;
  /** World X extent of the simulated rectangle, metres. */
  width?: number;
  /** World Z extent of the simulated rectangle, metres. */
  depth?: number;
  /** Mist ceiling above the terrain, metres. */
  height?: number;
  /** Mist floor above the terrain, metres. */
  baseHeight?: number;
  /** Initial world centre of the window. */
  center?: THREE.Vector2 | THREE.Vector3;
  /** Matching CPU/GPU terrain samplers, e.g. `heightfieldTerrain(grid)`; flat when omitted. */
  terrain?: TerrainHeight;
  /** Hard world-space edge for the mist (a room, an arena floor); the window edge otherwise. */
  bounds?: FluidBounds;
  /** Pressure passes per step (default 4). Each starts from the last frame's pressure, so few are enough. */
  pressureIterations?: number;
  /** Density dissipation per 60 Hz step (0.995 = lingering, 0.98 = quick fade). */
  dissipation?: number;
  /** Vorticity confinement strength. */
  vorticity?: number;
  /** Ray-march steps per pixel. */
  steps?: 24 | 48 | 96;
  /** Scroll the window with follow(); off for a fixed arena. */
  scrolling?: boolean;
  /**
   * false builds no volume meshes: the host draws the fields itself through `frame`,
   * `densityNode` and `mistMarch` (a renderer with its own depth buffer, a deferred look pass).
   * `group` stays empty and `visible` has no effect.
   */
  render?: boolean;
  /** Wake slots for moving actors (1..12, default 4). Each costs a little shader time whether used or not. */
  movers?: number;
  /** Static obstacle slots (1..12, default 4). */
  obstacles?: number;
  /**
   * Seconds for a cut to heal: back to the authored sources, and back to the ambient (default 2.5
   * and 7). Long enough that a wake lingers and the wind can carry the banks before they re-form.
   */
  recovery?: { sources?: number; ambient?: number };
  /**
   * How soon stirred mist settles, per second (default 2.5). Higher is heavier: a trail stays open
   * instead of being drawn shut by its own slipstream. 0 keeps the air swirling.
   */
  drag?: number;
  /** How far a mover's wake swings left and right, as a share of its speed (default 0.9): 0 is a straight wake. */
  curl?: number;
  /** Walls: the mist neither stands in them nor is pushed through them, e.g. `new MistBarrier(mistBarrierGrid(floors, walls))`. */
  barrier?: MistBarrier;
  /** How fast mist slides down a 45° slope, m/s (default 0.35): it thins on ridges and pools in hollows. 0 is off. */
  drain?: number;
  /** The ambient banks: contrast 0 is a flat sheet, 0.5 deep banks (default 0.35); wavelength in metres (default 12). */
  banks?: { contrast?: number; wavelength?: number };
  /**
   * A host-owned frame to write into instead of a new one, so a program the host compiled against
   * it keeps serving when windows are rebuilt (a dungeon's room, then the overworld's scrolling window).
   * Its terrain is used in place of `terrain`.
   */
  frame?: MistFrame;
  /** Also keep a map of how the forces lean and rustle plants, for a grass shader; see BendField (`mist.bend`). */
  bend?: boolean;
}

export interface MistEmitOptions {
  /** World velocity the stamp imparts, m/s. */
  velocity?: THREE.Vector3;
  /** 0..2 heat written to the temperature channel: renders with the hot palette colour. */
  heat?: number;
  /** Seconds the stamp stays active; omit for a persistent source you clear yourself. */
  duration?: number;
}

/**
 * What a force does to the mist it touches. Distances are how far the mist ends up moved, so a force
 * looks the same at any frame rate.
 */
export interface MistTouch {
  /** Reach around the path, metres. Mist further below or above than this is not touched. */
  radius: number;
  /** Metres the mist is carried along with the motion. */
  push?: number;
  /** Metres the mist is moved out of the way: to both sides of a path, outward from a point, toward the tip of a blade. */
  part?: number;
  /** Share of the thing's own speed the air takes on (0..1): what makes the mist curl behind it. */
  stir?: number;
  /** Speed at which the air circles the path or point, m/s; negative turns the other way. */
  swirl?: number;
  /** Share of the mist scattered into thin air (0..1); it returns at the ambient's pace. */
  clear?: number;
  /** How torn the edge is: 0 is smooth, 1 ragged. Default 0.6. */
  ragged?: number;
}

/** One force for one step: a point, or a line from `from` to `to`. */
export interface MistForce extends MistTouch {
  from: THREE.Vector3;
  to?: THREE.Vector3;
  /** Where `push` and `stir` point, and for `stir` how fast (m/s). */
  velocity?: THREE.Vector3;
}

/** A blade swung round a point without the host tracking it. Angles in radians, +Z at 0 and +X at π/2. */
export interface MistSwing extends MistTouch {
  /** Read every step, so a live vector makes the swing follow its owner. Its height is the ground the owner stands on. */
  center: THREE.Vector3;
  /** Direction of the blade at the start and at the end; the swing goes the way the numbers do. */
  from: number;
  to: number;
  /** Distance from the centre to the tip, and to where the blade begins (default a third of it). */
  reach: number;
  inner?: number;
  /** Height of the blade above `center`, or at the start and the end of the swing. Default 0.4. */
  height?: number | readonly [number, number];
  /** Seconds from start to end; default 0.18. */
  duration?: number;
}

type Track = { kind: 'trail' | 'blade'; points: THREE.Vector3[]; before: THREE.Vector3[]; touch: MistTouch; since: number; idle: number; moved: boolean };
type Swing = MistSwing & { age: number };

/** A track not reported for this long has ended. */
const TRACK_TIMEOUT = 0.25;
/** A longer jump between two reports is a teleport, not a motion. */
const TRACK_JUMP = 8;
/** Fastest air a force leaves behind, m/s. */
const STIR_LIMIT = 9;

type Slot = { ttl: number; key: string | null };

const STAMP_SLOTS = 8;
/** A blanket raised from nothing rolls in at this pace (seconds) for this long, however slowly cuts heal. */
const FILL_RATE = 0.5;
const FILL_TIME = 2;

/**
 * Host-facing ground mist: a bounded, player- or arena-centred 2D fluid field rendered as a
 * shallow ray-marched volume. World units everywhere; the class owns slot allocation and
 * lifetimes, so a host only reports what happened (a blast here, an actor moving there,
 * wind from the east) and never touches texture coordinates.
 *
 * Requires a WebGPU backend: the solver is compute shaders. Check `GroundMist.isSupported`
 * before constructing one on a renderer that may have fallen back to WebGL2.
 */
export class GroundMist {
  readonly group = new THREE.Group();
  readonly solver: FluidFire;
  readonly window: SimulationWindow;
  readonly width: number;
  readonly depth: number;
  /** Mist ceiling above the terrain, metres; see `setHeight`. */
  height: number;
  readonly baseHeight: number;
  /** The march's live uniforms: a host compositing the mist itself reads them (see MistMarch). */
  readonly frame: MistFrame;
  /** The current density/heat field as a texture node; re-pointed every update(), never rebuilt. */
  readonly densityNode: ReturnType<typeof texture>;
  /** The current velocity field (RG cells per second, V = +Z; the air's disturbance, without the wind) as a texture node, re-pointed every update(). */
  readonly velocityNode: ReturnType<typeof texture>;

  /** How plants in the window lean, when built with `bend: true`. */
  readonly bend: BendField | null;
  private readonly shoveNode: ReturnType<typeof texture>;
  private readonly volumes: [THREE.Mesh, THREE.Mesh] | null;
  private readonly stamps: Slot[] = Array.from({ length: STAMP_SLOTS }, () => ({ ttl: 0, key: null }));
  private readonly tracks = new Map<string, Track>();
  private readonly swings = new Set<Swing>();
  private readonly vortices: Slot[] = Array.from({ length: GROUND_VORTEX_COUNT }, () => ({ ttl: 0, key: null }));
  private readonly movers = new Map<string, number>();
  private readonly obstacles = new Map<string, number>();
  private readonly scrolling: boolean;
  private readonly barrier: MistBarrier | undefined;
  private readonly uv = new THREE.Vector2();
  private readonly cells = new THREE.Vector2();
  private readonly forward = new THREE.Vector2();
  private readonly scratch = new THREE.Vector3();
  private readonly sceneProxy = new THREE.Scene();
  /** The wind in world metres per second, and how far it has carried the mist's detail. */
  private readonly windMetres = new THREE.Vector2();
  private readonly driftMetres = new THREE.Vector2();
  private readonly recovery: { sources: number; ambient: number };
  private ambientDensity = 0;
  private fillLeft = 0;
  private terrainVersion: number | undefined;
  private drain: number;
  private pace = 1;
  private _visible = true;

  /** True when the renderer runs on the WebGPU backend, which the compute solver needs. */
  static isSupported(renderer: THREE.WebGPURenderer): boolean {
    const backend = (renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
    return !!backend?.isWebGPUBackend;
  }

  constructor(renderer: THREE.WebGPURenderer, options: GroundMistOptions = {}) {
    this.width = options.width ?? 16;
    this.depth = options.depth ?? 16;
    this.height = options.height ?? 0.9;
    this.baseHeight = options.baseHeight ?? 0.02;
    this.scrolling = options.scrolling ?? false;
    this.barrier = options.barrier;
    const resolution = options.resolution ?? 128;
    // The solver keeps its own group in a throwaway scene: its benchmark visuals are off and
    // this class renders the fields itself.
    this.solver = new FluidFire(this.sceneProxy, renderer, {
      resolution,
      particleCount: 1,
      width: this.width,
      height: this.depth,
      visuals: false,
      bounds: options.bounds,
      moverSlots: options.movers,
      obstacleSlots: options.obstacles,
      blastSlots: 0,
      barrier: options.barrier,
      terrain: options.frame?.terrain ?? options.terrain,
    });
    const p = this.solver.parameters;
    p.buoyancy = 0;
    p.vorticity = options.vorticity ?? 6;
    p.dissipation = options.dissipation ?? 0.995;
    p.cooling = 0.99;
    p.injectionRadius = 0.08;
    p.injectionDensity = 1.2;
    p.injectionTemperature = 0;
    p.velocityStrength = 0;
    p.pressureIterations = options.pressureIterations ?? 4;
    p.pressureCarry = 0.99;
    p.groundFlow = true;
    p.dynamicFog = false;
    p.groundVolume = true;
    this.recovery = { sources: options.recovery?.sources ?? 2.5, ambient: options.recovery?.ambient ?? 7 };
    this.applyRecovery();
    this.solver.setGroundDrag(options.drag ?? 2.5);
    this.solver.setMoverCurl(options.curl ?? 0.9);
    this.drain = options.drain ?? 0.35;
    this.solver.setAmbientBanks(options.banks?.contrast ?? 0.35, options.banks?.wavelength ?? 12);
    const center = options.center ? new THREE.Vector2(options.center.x, 'z' in options.center ? options.center.z : options.center.y) : new THREE.Vector2();
    this.window = new SimulationWindow({ width: this.width, depth: this.depth, resolution, lookAhead: 0, recenterFraction: 0.2 }, center);
    this.frame = options.frame ?? createMistFrame({ terrain: options.terrain ?? flatTerrain });
    setMistFrameWindow(this.frame, { width: this.width, depth: this.depth, resolution, baseHeight: this.baseHeight, height: this.height });
    if (options.bounds) {
      this.frame.boundsMin.value.set(options.bounds.minX, options.bounds.minZ);
      this.frame.boundsMax.value.set(options.bounds.maxX, options.bounds.maxZ);
      this.solver.setRoomBounds(true, this.window.getCenter());
    } else {
      this.frame.boundsMin.value.set(-1e6, -1e6);
      this.frame.boundsMax.value.set(1e6, 1e6);
    }
    this.frame.steps.value = options.steps ?? 48;
    const [s0, s1] = this.solver.scalarFields;
    const [v0] = this.solver.velocityFields;
    this.densityNode = texture(s0);
    this.velocityNode = texture(v0);
    this.shoveNode = texture(this.solver.forces.shoveTexture);
    this.bend = options.bend ? new BendField(renderer, resolution, this.width, this.depth, this.velocityNode, this.shoveNode) : null;
    this.volumes = (options.render ?? true) ? [this.makeVolume(s0), this.makeVolume(s1)] : null;
    this.group.name = 'ninja3js ground mist';
    this.placeGroup();
    this.sync();
  }

  get visible(): boolean {
    return this._visible;
  }

  set visible(on: boolean) {
    this._visible = on;
    this.sync();
  }

  /** How many wake slots the solver was built with. */
  get moverSlots(): number {
    return this.solver.moverSlots;
  }

  /** How many obstacle slots the solver was built with. */
  get obstacleSlots(): number {
    return this.solver.obstacleSlots;
  }

  /** World centre of the simulated rectangle. */
  get center(): THREE.Vector2 {
    return this.window.getCenter();
  }

  /** The current density/heat field texture (R density, G heat); changes every update(). */
  get densityTexture(): THREE.StorageTexture {
    return this.solver.scalarFields[this.solver.currentScalarFieldIndex]!;
  }

  /** The current velocity field texture (RG cells per second, V = +Z; the disturbance, without the wind); changes every update(). */
  get velocityTexture(): THREE.StorageTexture {
    return this.solver.velocityFields[this.solver.currentVelocityFieldIndex]!;
  }

  /**
   * Moves the window to follow a position (a player, the camera focus). With `scrolling` on,
   * the fields scroll in whole cells and keep their contents; off, the call is ignored.
   */
  follow(position: THREE.Vector3): void {
    if (!this.scrolling) return;
    const shift = this.window.update(position);
    if (shift) {
      this.solver.scrollFields(shift.cells);
      this.bend?.scroll(shift.cells);
    }
    this.placeGroup();
  }

  /** Something stands on the plants here; call every step while it does, after `follow()`. `weight` is how much of it is on the ground, `from` where it was a step ago. */
  press(position: THREE.Vector3, radius: number, weight = 1, from = position): void {
    const c = this.window.getCenter();
    this.bend?.press(position.x - c.x, position.z - c.y, radius, weight, from.x - c.x, from.z - c.y);
  }

  /**
   * Baseline mist the whole field relaxes toward (0 = none, 0.5 = a soft blanket, 1 = thick).
   * Raised from none it rolls in within a couple of seconds; later changes follow the recovery time.
   */
  setAmbient(density: number, heat = 0): void {
    if (density <= 0) this.fillLeft = 0;
    else if (this.ambientDensity <= 0) this.fillLeft = FILL_TIME;
    this.ambientDensity = density;
    this.applyRecovery();
    this.solver.setAmbientDensity(density, heat);
  }

  /** Lays the ambient mist down at once, as if it had always been there; call after `setAmbient()` when a place opens. */
  fill(): void {
    this.fillLeft = 0;
    this.applyRecovery();
    this.solver.fillAmbient();
  }

  /** The mist that lies undisturbed at a world X/Z, for a shader: the ambient banks where walls and `bounds` allow it, in or out of the window. */
  restingDensity(worldXZ: TSLNode): TSLNode {
    const { boundsMin: low, boundsMax: high } = this.frame;
    const inside = worldXZ.x.greaterThanEqual(low.x).and(worldXZ.x.lessThanEqual(high.x)).and(worldXZ.y.greaterThanEqual(low.y)).and(worldXZ.y.lessThanEqual(high.y)).select(float(1), float(0));
    const open = this.barrier ? this.barrier.open(worldXZ) : float(1);
    return this.solver.ambientOver(worldXZ).x.mul(inside).mul(smoothstep(0.2, 0.8, open));
  }

  /** Cool and hot mist colours; the temperature channel blends between them. */
  setPalette(base: THREE.ColorRepresentation, hot: THREE.ColorRepresentation = base): void {
    this.frame.baseTint.value.set(base);
    this.frame.hotTint.value.set(hot);
  }

  /**
   * Overall thickness, the density threshold that shapes the visible edge, and the stylised shape:
   * `lobes` (0..0.5) how deeply billows cut the ceiling, `wisps` (0..1) how torn thin mist is,
   * `relief` (0..1) sunlit and shaded sides, `glow` the light seen through the mist toward the sun,
   * `billowSize` the largest billows in metres. For a plain smooth sheet set the first four to 0.
   */
  setLook(opts: { opacity?: number; opticalDepth?: number; edge?: [number, number]; lobes?: number; wisps?: number; relief?: number; glow?: number; billowSize?: number; dither?: boolean; steps?: 24 | 48 | 96 }): void {
    if (opts.opacity !== undefined) this.frame.opacityScale.value = opts.opacity;
    if (opts.opticalDepth !== undefined) this.frame.opticalDepthScale.value = opts.opticalDepth;
    if (opts.edge) this.frame.densityEdge.value.set(opts.edge[0], opts.edge[1]);
    if (opts.lobes !== undefined) this.frame.heightLobes.value = opts.lobes;
    if (opts.wisps !== undefined) this.frame.wisps.value = opts.wisps;
    if (opts.relief !== undefined) this.frame.relief.value = opts.relief;
    if (opts.glow !== undefined) this.frame.glow.value = opts.glow;
    if (opts.billowSize !== undefined) this.frame.billowSize.value = Math.max(0.1, opts.billowSize);
    if (opts.dither !== undefined) this.frame.jitter.value = opts.dither ? 1 : 0;
    if (opts.steps !== undefined) this.frame.steps.value = opts.steps;
  }

  /** `worldDirection` is the way the light travels (sun toward scene), so it points down for a sun. */
  setLighting(ambient: THREE.ColorRepresentation, directional: THREE.ColorRepresentation, worldDirection?: THREE.Vector3): void {
    this.frame.ambientColor.value.set(ambient);
    this.frame.lightColor.value.set(directional);
    if (worldDirection && worldDirection.lengthSq() > 1e-6) {
      this.frame.lightDirection.value.copy(worldDirection).normalize();
      this.frame.lightUvDirection.value.set(worldDirection.x / this.width, worldDirection.z / this.depth).normalize();
    }
  }

  /** Up to three local scattering lights (an impact flash, a glowing attacker). */
  setPointLight(index: number, position: THREE.Vector3, tint: THREE.ColorRepresentation, intensity: number, range: number): void {
    const light = this.frame.pointLights[index];
    if (!light) throw new Error('GroundMist supports three local lights.');
    light.positionRange.value.set(position.x, position.y, position.z, Math.max(range, 0.01));
    light.radiance.value.set(tint).multiplyScalar(Math.max(0, intensity));
  }

  clearPointLight(index: number): void {
    this.frame.pointLights[index]?.radiance.value.setRGB(0, 0, 0);
  }

  /**
   * Broad world-space wind the whole field drifts toward, m/s. The field's velocity relaxes to it
   * over about a second, and the ambient banks and the march's detail are carried along with it
   * (`drift`), so the mist reads as weather passing even where nothing disturbs it.
   */
  setWind(worldVelocity: THREE.Vector3): void {
    this.windMetres.set(worldVelocity.x, worldVelocity.z);
    this.frame.wind.value.copy(this.windMetres);
    this.solver.setGroundWind(this.cellsPerSecond(worldVelocity.x, worldVelocity.z));
  }

  /** World metres the wind has carried the mist's detail so far; also written to `frame.drift`. */
  get drift(): THREE.Vector2 {
    return this.driftMetres;
  }

  /** Seconds for a cut to heal back to the sources and to the ambient (see the options). */
  setRecovery(sourceSeconds: number, ambientSeconds: number): void {
    this.recovery.sources = sourceSeconds;
    this.recovery.ambient = ambientSeconds;
    this.applyRecovery();
  }

  /** How soon stirred mist settles, per second (see the options). */
  setDrag(perSecond: number): void {
    this.solver.setGroundDrag(perSecond);
  }

  /** How far wakes swing left and right as movers walk (see the options). */
  setCurl(share: number): void {
    this.solver.setMoverCurl(share);
  }

  /** How fast `MistSurface`'s noise layers slide over each other without any wind: 1 is about 0.15 m/s, 0 holds them still. */
  setPace(pace: number): void {
    this.pace = Math.max(0, pace);
  }

  /** The mist's ceiling above the terrain, metres. */
  setHeight(metres: number): void {
    this.height = Math.max(0.05, metres);
    this.frame.heights.value.y = this.height;
    this.fitTerrain();
  }

  /** How fast mist slides downhill (see the options). */
  setDrain(metresPerSecond: number): void {
    this.drain = metresPerSecond;
    this.fitTerrain();
  }

  /** The ambient banks' contrast (0..0.5) and wavelength in metres (see the options). */
  setBanks(contrast: number, wavelengthMetres: number): void {
    this.solver.setAmbientBanks(contrast, wavelengthMetres);
  }

  /** The share of a mover's speed at which it parts the mist ahead of it (default 0.9; 0 only stirs). */
  setMoverPush(share: number): void {
    this.solver.setMoverPush(share);
  }

  /**
   * A density source at a world position. Returns the slot, which `clearEmit` releases early;
   * with `duration` the slot frees itself. Keyed emits (same key) reuse their slot.
   */
  emit(position: THREE.Vector3, radius: number, density: number, opts: MistEmitOptions = {}, key: string | null = null): number {
    const slot = this.allocate(this.stamps, key);
    const s = this.stamps[slot]!;
    s.ttl = opts.duration ?? Infinity;
    s.key = key;
    const v = opts.velocity ?? this.scratch.set(0, 0, 0);
    this.solver.setGroundStamp(slot, this.window.worldToUv(position, this.uv), radius / Math.min(this.width, this.depth), density, this.cellsPerSecond(v.x, v.z), opts.heat ?? 0);
    return slot;
  }

  clearEmit(slot: number): void {
    const s = this.stamps[slot];
    if (!s) return;
    s.ttl = 0;
    s.key = null;
    this.solver.clearGroundStamp(slot);
  }

  /**
   * The base of every moving effect: one force on the mist, for the next step only. A line from
   * `from` to `to` covers everything between, so fast things leave no gaps. Heights count: a force
   * above the mist reaches down only as far as its radius. Returns false when a step's list is full.
   */
  force(force: MistForce): boolean {
    const velocity = force.velocity ?? this.scratch.subVectors(force.to ?? force.from, force.from);
    return this.addForce(force.from, force.to ?? force.from, force, velocity, velocity, 0);
  }

  /**
   * Something flying or running through the mist: a bullet, an arrow, a dash. Report where it is
   * every frame under its own key; the mist feels the whole way from the last report to this one,
   * and the speed comes from it. The track ends when the reports stop, or with `endTrack`.
   */
  trail(key: string, position: THREE.Vector3, touch: MistTouch): void {
    this.report(key, 'trail', [position], touch);
  }

  /**
   * A weapon's edge: report where its hilt and tip are every frame of the swing (two bones, two
   * sockets). Everything the edge sweeps over since the last report is cut and dragged along.
   */
  blade(key: string, hilt: THREE.Vector3, tip: THREE.Vector3, touch: MistTouch): void {
    this.report(key, 'blade', [hilt, tip], touch);
  }

  endTrack(key: string): void {
    this.tracks.delete(key);
  }

  /** A blade swung from one direction to another in `duration` seconds, for a host without a weapon to track. */
  swing(swing: MistSwing): void {
    this.swings.add({ ...swing, age: 0 });
  }

  /** A burst from a point: the mist within `radius` metres is thrown outward by about `outwardSpeed * duration` metres. */
  blast(position: THREE.Vector3, radius: number, outwardSpeed: number, duration = 0.25): void {
    this.force({ from: position, radius, part: Math.min(outwardSpeed * duration, radius * 0.7), clear: 0.25 });
  }

  /**
   * A blade stroke across `yaw` (radians, the actor's facing: +Z at 0, +X at π/2): short for a
   * `swing` of 115 degrees, right to left, whose middle passes through `position`.
   */
  slash(position: THREE.Vector3, yaw: number, halfLength: number, width: number, speed: number, duration = 0.2): void {
    const reach = halfLength * 1.25;
    const center = position.clone();
    center.x -= Math.sin(yaw) * reach * 0.7;
    center.z -= Math.cos(yaw) * reach * 0.7;
    this.swing({ center, from: yaw - 1, to: yaw + 1, reach, radius: width * 0.8, duration, push: Math.min(speed * duration * 0.2, 0.6), part: 0.15, stir: 0.35, clear: 0.5 });
  }

  /**
   * A swirl of `radius` metres: the mist inside turns at `rimSpeed` m/s at the rim (negative for
   * the other direction) and is drawn in at `inwardSpeed` m/s (negative pushes out). Keyed swirls
   * (a channelled skill) refresh their slot each call; the slot frees itself after `duration`.
   */
  vortex(position: THREE.Vector3, radius: number, rimSpeed: number, inwardSpeed = 0, duration = 0.5, key: string | null = null): number {
    const slot = this.allocate(this.vortices, key);
    const v = this.vortices[slot]!;
    v.ttl = duration;
    v.key = key;
    const scale = this.solver.resolution / Math.min(this.width, this.depth);
    this.solver.setGroundVortex(slot, this.window.worldToUv(position, this.uv), radius / Math.min(this.width, this.depth), rimSpeed * scale, inwardSpeed * scale);
    return slot;
  }

  clearVortex(slot: number): void {
    const v = this.vortices[slot];
    if (!v) return;
    v.ttl = 0;
    v.key = null;
    this.solver.clearGroundVortex(slot);
  }

  /**
   * The wake of something moving through the mist; call every frame while it moves. Returns
   * false when every wake slot is taken by other keys, so the host can choose which actors matter.
   */
  mover(key: string, position: THREE.Vector3, velocity: THREE.Vector3, radius: number): boolean {
    let slot = this.movers.get(key);
    if (slot === undefined) {
      if (this.movers.size >= this.solver.moverSlots) return false;
      slot = this.freeSlot(this.movers, this.solver.moverSlots);
      this.movers.set(key, slot);
    }
    this.solver.setGroundMover(slot, this.window.worldToUv(position, this.uv), radius / Math.min(this.width, this.depth), this.cellsPerSecond(velocity.x, velocity.z));
    return true;
  }

  clearMover(key: string): void {
    const slot = this.movers.get(key);
    if (slot === undefined) return;
    this.movers.delete(key);
    this.solver.clearGroundMover(slot);
  }

  /** A static footprint the mist flows around and never enters. Returns false when the slots are full. */
  setObstacle(key: string, position: THREE.Vector3, radius: number): boolean {
    let slot = this.obstacles.get(key);
    if (slot === undefined) {
      if (this.obstacles.size >= this.solver.obstacleSlots) return false;
      slot = this.freeSlot(this.obstacles, this.solver.obstacleSlots);
      this.obstacles.set(key, slot);
    }
    this.solver.setGroundObstacle(slot, this.window.worldToUv(position, this.uv), radius / Math.min(this.width, this.depth));
    return true;
  }

  clearObstacle(key: string): void {
    const slot = this.obstacles.get(key);
    if (slot === undefined) return;
    this.obstacles.delete(key);
    this.solver.clearGroundObstacle(slot);
  }

  /** Releases every stamp, track, swing, vortex, mover and obstacle and lets the field dissipate. */
  clearAll(): void {
    this.stamps.forEach((_, i) => this.clearEmit(i));
    this.tracks.clear();
    this.swings.clear();
    this.vortices.forEach((_, i) => this.clearVortex(i));
    for (const key of [...this.movers.keys()]) this.clearMover(key);
    for (const key of [...this.obstacles.keys()]) this.clearObstacle(key);
    this.setWind(this.scratch.set(0, 0, 0));
    this.setAmbient(0);
  }

  /** Advances the solver one step and selects the current field for rendering. */
  update(dt: number): void {
    // The wind carries the detail at the solver's own clamped step, so both stay in step.
    const step = Math.min(Math.max(dt, 1 / 240), 1 / 30);
    this.driftMetres.addScaledVector(this.windMetres, step);
    this.frame.time.value += step;
    this.frame.churn.value += step * this.pace;
    this.frame.drift.value.copy(this.driftMetres);
    this.solver.setAmbientDrift(this.driftMetres);
    for (const [i, s] of this.stamps.entries()) {
      if (s.ttl === Infinity || s.ttl <= 0) continue;
      s.ttl -= dt;
      if (s.ttl <= 0) this.clearEmit(i);
    }
    this.runTracks(dt);
    this.runSwings(dt);
    for (const [i, v] of this.vortices.entries()) {
      if (v.ttl === Infinity || v.ttl <= 0) continue;
      v.ttl -= dt;
      if (v.ttl <= 0) this.clearVortex(i);
    }
    if (this.frame.terrain.version !== this.terrainVersion) this.fitTerrain();
    this.solver.update(dt);
    if (this.fillLeft > 0) {
      this.fillLeft -= step;
      this.applyRecovery();
    }
    this.sync();
    this.bend?.update(step);
  }

  dispose(): void {
    this.solver.dispose();
    this.bend?.dispose();
    this.group.removeFromParent();
    for (const v of this.volumes ?? []) {
      v.geometry.dispose();
      (v.material as THREE.Material).dispose();
    }
  }

  private report(key: string, kind: Track['kind'], points: readonly THREE.Vector3[], touch: MistTouch): void {
    const track = this.tracks.get(key);
    if (!track || track.kind !== kind) {
      this.tracks.set(key, { kind, points: points.map((p) => p.clone()), before: points.map((p) => p.clone()), touch, since: 0, idle: 0, moved: false });
      return;
    }
    track.points.forEach((p, i) => p.copy(points[i]!));
    track.touch = touch;
    track.moved = true;
    track.idle = 0;
  }

  private runTracks(dt: number): void {
    for (const [key, track] of this.tracks) {
      track.since += dt;
      if (!track.moved) {
        track.idle += dt;
        if (track.idle > TRACK_TIMEOUT) this.tracks.delete(key);
        continue;
      }
      const { points, before, touch } = track;
      if (points[0]!.distanceTo(before[0]!) < TRACK_JUMP) {
        if (track.kind === 'trail') this.sweepPoint(before[0]!, points[0]!, touch, track.since);
        else this.sweepBlade(before[0]!, before[1]!, points[0]!, points[1]!, touch, track.since);
      }
      before.forEach((p, i) => p.copy(points[i]!));
      track.since = 0;
      track.moved = false;
    }
  }

  private runSwings(dt: number): void {
    const ends = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] as const;
    for (const swing of this.swings) {
      const duration = Math.max(swing.duration ?? 0.18, 1 / 240);
      const start = swing.age / duration;
      swing.age += dt;
      const end = Math.min(swing.age / duration, 1);
      // A swing starts and ends at rest, so it is quickest in the middle.
      const eased = (t: number): number => t * t * (3 - 2 * t);
      const [low, high] = typeof swing.height === 'number' || !swing.height ? [swing.height ?? 0.4, swing.height ?? 0.4] as const : swing.height;
      const pose = (t: number, hilt: THREE.Vector3, tip: THREE.Vector3): void => {
        const share = eased(t);
        const yaw = THREE.MathUtils.lerp(swing.from, swing.to, share);
        const y = swing.center.y + THREE.MathUtils.lerp(low, high, share);
        const inner = swing.inner ?? swing.reach / 3;
        hilt.set(swing.center.x + Math.sin(yaw) * inner, y, swing.center.z + Math.cos(yaw) * inner);
        tip.set(swing.center.x + Math.sin(yaw) * swing.reach, y, swing.center.z + Math.cos(yaw) * swing.reach);
      };
      // Pieces of at most 20 degrees keep the arc round on a slow frame.
      const pieces = Math.max(1, Math.ceil(Math.abs((eased(end) - eased(start)) * (swing.to - swing.from)) / 0.35));
      for (let i = 0; i < pieces; i++) {
        pose(THREE.MathUtils.lerp(start, end, i / pieces), ends[0], ends[1]);
        pose(THREE.MathUtils.lerp(start, end, (i + 1) / pieces), ends[2], ends[3]);
        this.sweepBlade(ends[0], ends[1], ends[2], ends[3], swing, dt / pieces);
      }
      if (end >= 1) this.swings.delete(swing);
    }
  }

  private sweepPoint(from: THREE.Vector3, to: THREE.Vector3, touch: MistTouch, seconds: number): void {
    const motion = this.scratch.subVectors(to, from);
    const heading = motion.clone();
    this.addForce(from, to, touch, heading, motion.divideScalar(Math.max(seconds, 1 / 240)), 0);
  }

  /** The area a blade covers between two poses, as overlapping strokes side by side from hilt to tip. */
  private sweepBlade(hiltA: THREE.Vector3, tipA: THREE.Vector3, hiltB: THREE.Vector3, tipB: THREE.Vector3, touch: MistTouch, seconds: number): void {
    const strokes = THREE.MathUtils.clamp(Math.ceil(hiltB.distanceTo(tipB) / Math.max(touch.radius * 0.9, 0.05)), 1, 8);
    const from = new THREE.Vector3();
    const to = new THREE.Vector3();
    const edge = new THREE.Vector3().subVectors(tipB, hiltB).setY(0).normalize();
    for (let i = 0; i < strokes; i++) {
      const share = strokes === 1 ? 0.5 : i / (strokes - 1);
      from.lerpVectors(hiltA, tipA, share);
      to.lerpVectors(hiltB, tipB, share);
      const motion = to.clone().sub(from);
      this.addForce(from, to, touch, motion, motion.clone().divideScalar(Math.max(seconds, 1 / 240)), share, edge);
    }
  }

  /** Radius left of a force at a point once its height above the mist is taken off. */
  private reachAt(point: THREE.Vector3, radius: number): number {
    const top = this.frame.terrain.sample(point.x, point.z) + this.baseHeight + this.height * 0.75;
    const gap = Math.max(0, point.y - top);
    return gap >= radius ? 0 : Math.sqrt(radius * radius - gap * gap);
  }

  /** `fling` is how far along a blade this stroke lies: its share of `part` goes toward the tip instead of aside. */
  private addForce(from: THREE.Vector3, to: THREE.Vector3, touch: MistTouch, heading: THREE.Vector3, velocity: THREE.Vector3, fling: number, edge?: THREE.Vector3): boolean {
    const ra = this.reachAt(from, touch.radius);
    const rb = this.reachAt(to, touch.radius);
    if (ra <= 0 && rb <= 0) return true;
    const c = this.window.getCenter();
    const reach = touch.radius * 1.5;
    if (Math.max(from.x, to.x) + reach < c.x - this.width / 2 || Math.min(from.x, to.x) - reach > c.x + this.width / 2) return true;
    if (Math.max(from.z, to.z) + reach < c.y - this.depth / 2 || Math.min(from.z, to.z) - reach > c.y + this.depth / 2) return true;
    const length = Math.hypot(heading.x, heading.z);
    const push = length > 1e-5 ? (touch.push ?? 0) / length : 0;
    const part = touch.part ?? 0;
    const speed = Math.hypot(velocity.x, velocity.z);
    const stir = (touch.stir ?? 0) * Math.min(1, STIR_LIMIT / Math.max(speed * (touch.stir ?? 0), 1e-5));
    return this.solver.forces.add({
      ax: from.x - c.x, ay: from.z - c.y, bx: to.x - c.x, by: to.z - c.y, ra, rb,
      shoveX: heading.x * push + (edge ? edge.x * part * fling : 0),
      shoveY: heading.z * push + (edge ? edge.z * part * fling : 0),
      part: edge ? 0 : part,
      airX: velocity.x * stir, airY: velocity.z * stir, swirl: touch.swirl ?? 0,
      clear: THREE.MathUtils.clamp(touch.clear ?? 0, 0, 1), ragged: THREE.MathUtils.clamp(touch.ragged ?? 0.6, 0, 1),
    });
  }

  private applyRecovery(): void {
    const { sources, ambient } = this.recovery;
    this.solver.setRecovery(sources, this.fillLeft > 0 ? Math.min(ambient, FILL_RATE) : ambient);
  }

  private sync(): void {
    const index = this.solver.currentScalarFieldIndex;
    this.volumes?.forEach((mesh, i) => (mesh.visible = this._visible && i === index));
    this.densityNode.value = this.densityTexture;
    this.velocityNode.value = this.velocityTexture;
    this.shoveNode.value = this.solver.forces.shoveTexture;
  }

  private placeGroup(): void {
    const c = this.window.getCenter();
    this.frame.worldCenter.value.copy(c);
    this.solver.setRoomBounds(this.frame.boundsMin.value.x > -1e5, c);
    this.solver.setAmbientAnchor(c);
    this.group.position.set(c.x, this.baseHeight, c.y);
    this.fitTerrain();
  }

  /** Fits the marched slab to the heights under the window. */
  private fitTerrain(): void {
    const { terrain, heights } = this.frame;
    const c = this.window.getCenter();
    const [low, high] = terrain.boundsWithin?.(c.x - this.width / 2, c.y - this.depth / 2, c.x + this.width / 2, c.y + this.depth / 2) ?? terrain.bounds ?? [-4, 4];
    this.terrainVersion = terrain.version;
    heights.value.z = low;
    heights.value.w = high;
    // Level ground has nowhere to drain, so it skips the pass.
    this.solver.setDrain(high - low > 0.05 ? this.drain : 0);
    for (const volume of this.volumes ?? []) {
      volume.scale.y = high - low + this.height;
      volume.position.y = (low + high + this.height) / 2;
    }
  }

  private cellsPerSecond(x: number, z: number): THREE.Vector2 {
    return this.cells.set((x * this.solver.resolution) / this.width, (z * this.solver.resolution) / this.depth);
  }

  private allocate(slots: Slot[], key: string | null): number {
    if (key) {
      const existing = slots.findIndex((s) => s.key === key);
      if (existing >= 0) return existing;
    }
    const free = slots.findIndex((s) => s.ttl <= 0);
    if (free >= 0) return free;
    // Everything busy: evict the one closest to expiring.
    let best = 0;
    for (let i = 1; i < slots.length; i++) if (slots[i]!.ttl < slots[best]!.ttl) best = i;
    return best;
  }

  private freeSlot(used: Map<string, number>, count: number): number {
    const taken = new Set(used.values());
    for (let i = 0; i < count; i++) if (!taken.has(i)) return i;
    throw new Error('No free slot');
  }

  /** The ray-marched volume over one scalar field: a back-face box proxy running the shared march. */
  private makeVolume(fieldTexture: THREE.StorageTexture): THREE.Mesh {
    const material = new THREE.MeshBasicNodeMaterial();
    material.fragmentNode = Fn(() => {
      const direction: any = positionWorld.sub(cameraPosition).normalize();
      const viewDirection = cameraViewMatrix.mul(vec4(direction, 0)).xyz;
      const opaqueDistance = viewportLinearDepth.mul(cameraFar.sub(cameraNear)).add(cameraNear).div(viewDirection.z.negate().max(0.0001));
      return mistMarch(this.frame, { field: fieldTexture, opaqueDistance, direction });
    })();
    material.transparent = true;
    material.depthWrite = false;
    material.depthTest = false;
    material.side = THREE.BackSide;
    const volume = new THREE.Mesh(new THREE.BoxGeometry(this.width, 1, this.depth), material);
    volume.frustumCulled = false;
    volume.renderOrder = 4;
    volume.name = 'Ground mist volume';
    this.group.add(volume);
    return volume;
  }
}
