# ninja3js

Stylised ground mist, GPU fluid and ground-response effects for Three.js WebGPU. Clean-room,
FluidNinja-inspired. **Current status (Oct 2026):** shipped as a package for its first host, the
[arena](https://github.com/Fl0tto/arena-showdown) 3D battle client (its M4). Read
[the resume checkpoint](./docs/RESUME.md) before continuing; [HANDOFF.md](./docs/HANDOFF.md)
contains the demo's implementation history.

## Using it as a package

```sh
pnpm add git+https://github.com/Fl0tto/ninja3js.git#v0.3.0   # or #<commit sha>
# or link a sibling checkout while hacking on both: "ninja3js": "link:../ninja3js"
```

`three` is a peer dependency (`>=0.184 <0.190`); the package ships TypeScript source through its
`exports`, so any Vite/esbuild host consumes it without a build step. The host compiles that source
with its own `@types/three`, so the library is type-checked against both 0.184 and 0.185 typings (the
few places they disagree are typed loosely on purpose). With a `link:` checkout, dedupe
`three` in the host's Vite config and map `three*` to the host's `@types/three` in its tsconfig
`paths`, or the two checkouts bring two copies.

```ts
import { GroundMist } from 'ninja3js';

const mist = new GroundMist(renderer, { width: 16, depth: 16, height: 0.9, resolution: 128 });
scene.add(mist.group);
mist.setAmbient(0.4);                                   // baseline blanket
mist.setPalette('#dfe7f1', '#ff9a4a');                  // cool mist, hot smoke
mist.setWind(new THREE.Vector3(2, 0, 0.5));            // streams the field, its banks and the march's detail; pillars deflect it
mist.setRecovery(2.5, 7);                               // seconds for a cut to heal (sources, ambient)
mist.setDrag(2.5);                                      // how soon stirred mist settles, per second; higher is heavier, trails stay open
mist.setCurl(0.9);                                      // how far a walker's wake swings left and right; 0 is a straight trail
mist.setBanks(0.35, 12);                                // ambient bank contrast and wavelength (metres)
mist.setLighting('#a9c0cb', '#fffaf0', sunTravel);     // shade colour, sun colour, the way the sunlight travels (points down)
mist.setLook({ lobes: 0.42, wisps: 0.9, relief: 0.6, glow: 0.6, billowSize: 2.2 }); // the stylised defaults; the first four at 0 = a plain sheet
mist.emit(position, 0.8, 1, { heat: 1.2, duration: 1.5 }); // a smoke source for 1.5 s
mist.blast(position, 2.5, 5);                           // shove the mist outward
mist.slash(position, yaw, 2.2, 0.5, 9);                 // shorthand for a swing across `yaw`; see Forces
mist.vortex(position, 3, 4, 0.6, 1.5, 'orbit');         // a swirl: 4 m/s at the rim, drawn in, keyed
mist.mover('player', position, velocity, 0.7);          // parts the mist ahead, a wake behind; every frame while moving
mist.setObstacle('pillar-nw', position, 1.1);           // the mist flows around it
mist.update(dt);                                        // before renderer.render()
```

Slot counts: 8 emits, 128 forces per step, 3 vortices, and `movers` / `obstacles` chosen at construction
(default 4 each, up to 12; every slot is unrolled into the solver shader, so size them for the host).

### Forces: bullets, blades, skills

Anything that moves can push the mist. The host reports where things are; what they do to the mist is a
plain object it can keep beside its weapons and skills:

```ts
import type { MistTouch } from 'ninja3js';

const bolt: MistTouch = { radius: 0.5, part: 0.32, push: 0.1, stir: 0.3, clear: 0.2 };
const edge: MistTouch = { radius: 0.3, push: 0.22, part: 0.18, stir: 0.45, clear: 0.5, ragged: 0.9 };

// Every frame while it exists, under its own key. The mist feels the whole way since the last report.
mist.trail(bullet.id, bullet.position, bolt);           // bullets, arrows, dashes, orbiting orbs
mist.blade(actor.id, hiltPosition, tipPosition, edge);  // the real edge of a weapon, from two bones or sockets

// Without a weapon to track: from one direction to another, in its own time.
mist.swing({ center: actor.position, from: yaw - 1.3, to: yaw + 1.3, reach: 1.8, duration: 0.2, ...edge });

// One step, any shape: a point bursts outward, a line parts to both sides.
mist.force({ from: position, radius: 2.6, part: 1.3, clear: 0.35 });
mist.force({ from: muzzle, to: target, radius: 0.6, part: 0.5 });                    // a beam
mist.force({ from: a, to: b, radius: 1, push: 1.5, velocity: direction });           // a wall of wind
```

| Field | What it does |
| --- | --- |
| `radius` | reach around the path, metres |
| `push` | metres the mist is carried along with the motion |
| `part` | metres it is moved aside: off a path, outward from a point, toward a blade's tip |
| `stir` | share of the thing's speed the air takes on, which curls the mist behind it |
| `swirl` | m/s at which the air circles the path or point |
| `clear` | share of the mist scattered for good; it returns at the ambient's pace |
| `ragged` | how torn the edge is |

Distances are how far the mist ends up moved, so a force looks the same at 30 and at 144 frames per
second. Heights count: a bolt flying above the mist only reaches down as far as its radius, and a high
swing leaves the mist alone. All forces are gathered in one pass, which is skipped when nothing moves.
`fog.html?range` shows them (keys 1 to 4), and `tools/force-validation.ts` checks them on the GPU.


### Grass that feels the same forces

Built with `bend: true`, a mist also keeps a map of how those forces lean plants over, for your grass shader:

```ts
const mist = new GroundMist(renderer, { bend: true, render: false }); // no visible mist needed
mist.press(feet, 0.75, 1, feetLastFrame);  // every frame for whatever stands on the grass
mist.update(dt);

// Per frame: hand the shader the current map and the ground it covers.
mapNode.value = mist.bend.texture; centre.value.copy(mist.center);
```

`RG` is the lean on X/Z (1 is flat; up to 1.8, which stays down longer), `B` how much the plants rustle.
Slashes, stomps and bullets lay them over, wakes and swirls lean them along, and `mist.bend.recovery` sets how
many seconds they take to rise.

### Mist on hills

```ts
import { GroundMist, heightfieldTerrain } from 'ninja3js';

// World heights in metres, X fastest; the first row lies on minZ, the last on minZ + depth.
const terrain = heightfieldTerrain({ heights, columns: 81, rows: 81, minX: -20, minZ: -20, width: 40, depth: 40 });
const mist = new GroundMist(renderer, { terrain });
terrain.set(nextGrid);                                  // an edit or a streamed chunk; no shader rebuild
```

The mist follows the surface and slides downhill, thinning on ridges and pooling in hollows; the
`drain` option or `mist.setDrain(0.35)` sets how fast (m/s on a 45° slope, 0 is off). Any other source
of heights works by implementing `TerrainHeight` itself. `mist.html?terrain=hills` shows it, and
`tools/heightfield-validation.ts` and `tools/drain-validation.ts` check the heights and the flow on the GPU.

### Drawing the mist yourself

A host with its own depth source (a deferred look pass, a G-buffer) runs the solver headless and
composites the same picture in its own pass:

```ts
import { GroundMist, createMistFrame, mistMarch, fieldSample } from 'ninja3js';
import { texture } from 'three/tsl';

// Once, when the host's pass is built: a frame and texture nodes the host owns.
const frame = createMistFrame();
const density = texture(placeholder);
const velocity = texture(placeholder);
// in the host's full-screen pass, per pixel:
const march = mistMarch(frame, { field: density, opaqueDistance, origin, direction });
colour = mix(colour, march.xyz, march.w);
// in a grass or tree material:
const { velocity: flow } = fieldSample(frame, { velocity, density }, positionWorld.xz);

// Per world (a room now, a scrolling window later), without touching the compiled pass:
const mist = new GroundMist(renderer, { width: 44, depth: 44, bounds, render: false, movers: 10, obstacles: 8, frame });
// Per frame, after mist.update(dt):
density.value = mist.densityTexture;
velocity.value = mist.velocityTexture;
```

The frame holds the march's live uniforms (window centre and size, cell size, heights, bounds,
palette, look, lights), so one compiled program serves every window the host builds; only the
terrain sampler is baked in. A `GroundMist` without `frame` makes its own, and its `densityNode` /
`velocityNode` are re-pointed to the current ping-pong texture every `update()`. `GroundMist`'s own
box volume runs the same `mistMarch` with `viewportLinearDepth` as its depth.

`GroundMist` is the host-facing class: one bounded X/Z window (fixed, or scrolling with
`follow()`), world units everywhere, slot allocation and lifetimes inside. It needs the WebGPU
backend (`GroundMist.isSupported(renderer)`); on a WebGL2 fallback the host simply does not create
one. `mist.html` is the smallest host example and `npm run smoke:mist` renders it headless on
SwiftShader's Vulkan ICD (real WebGPU, no GPU) and screenshots it.

The lower layers are exported too: `FluidFire` (the solver, with `visuals: false` for hosts that
render the fields themselves, configurable `bounds`, an ambient density floor and per-stamp heat),
`GroundFlowVolume` and `GroundResponseField` (the demo's fog/sand/snow/grass renderer),
`SimulationWindow`, `TerrainHeight`. Gameplay (the training chamber, sentinel, controls, benchmark
UI, demo terrain) stays in the demo.

## Mist as a displaced surface

`MistSurface` draws the same fluid as one sheet raised by the mist's density, instead of `GroundMist`'s
ray-marched box: thin mist is low, wakes and slashes are lit dents and ridges, and the detail is dragged
along by the flow.

```ts
const mist = new GroundMist(renderer, { render: false });
const surface = new MistSurface(renderer, mist);
surface.bounce.value.set('#8a5f3e'); // the ground's own light in low, thin mist
scene.add(surface.group);
// per frame, before rendering the scene
mist.update(dt);
surface.update(camera);
```

The simulated window can stay small in a large place: `new MistSurface(renderer, mist, { range: 120 })` draws
120 m across, and beyond the window the mist lies at rest, drifting but untouched. Ground that enters a
`scrolling` window brings its resting mist along. Call `mist.fill()` after `setAmbient()` when a place opens,
so the window does not start out empty.

Transparent effects need a `renderOrder` above 4 and `opacity * surface.veil()` to sink into the mist.
The look is in live uniforms: `extinction`, `softness`, `haze`, `puffiness`, `bump`, `flowTime`, `bounce`,
`lift` (0 is densest near the ground, 1 near the top) and `swell` (the largest noise layer). Three noise
sizes slide over each other even in still air; `mist.setPace()` sets how fast.

A host with a look pass and a depth of its own takes the mist as a node instead of the extra pass:

```ts
const surface = new MistSurface(renderer, mist, { render: false });
// in its full-screen pass; origin and direction are the scene camera's, not the quad's
const fog = surface.compose({ origin, direction, near, opaqueDistance });
colour = mix(colour, fog.rgb, fog.a);
```

### Walls

```ts
import { MistBarrier, mistBarrierGrid } from 'ninja3js';

const barrier = new MistBarrier(mistBarrierGrid(floorBoxes, wallBoxes)); // { minX, minZ, maxX, maxZ } in world metres
const mist = new GroundMist(renderer, { barrier, render: false });
```

The mist stays on the floors, and nothing pushes it through a wall.

`fog.html` compares the two: M switches, C cycles the camera (behind, low, inside the mist),
`?terrain=hills` puts it on hills.

## The demo

A standalone Three.js/WebGPU prototype of a 2.5D fire-and-smoke pipeline:

```text
RGBA16F 2D fluid fields -> GPU particle buffers -> 3D transparent sprites
```

The active implementation direction is a player-centred, landscape-aligned flow volume for localized fog, sand and snow. Its client-local MMO model, scrolling simulation window and interaction contract are documented in [Ground-flow volume](./docs/GROUND_FLOW_VOLUME.md). The current fire plume is retained as the compute/render benchmark from which that system evolves.

The implementation is clean-room. The supplied FluidNinja LIVE 2 project was used to identify architecture and visual techniques; no Unreal or FluidNinja source was copied into the shaders. See [the reference analysis](./docs/FLUIDNINJA_REFERENCE.md).

### Run

Requirements: a current Chrome or Edge build with WebGPU support, plus Node.js 20 or newer.

```powershell
npm install
npm run dev
```

Open the URL printed by Vite. The default Training Chamber combines mist, grass, Sand/Snow patches and reactive trees inside a stone room. Move through its south doorway with WASD; room walls block movement and contain effects. Click the armored sentinel to aim a sword slash: Modest/Powerful deal 18/42 damage once per stroke, with stagger and a health display. The sentinel marks your position with an amber circle before striking. Move clear or press Shift for a timed dodge (WASD sets direction; standing still dodges backward). The player has 100 health; each sentinel strike deals 25 damage. At zero health, movement, slashes and dodges stop. Retry encounter restores both characters, clears active attacks and returns you to the starting position. The HUD tracks health, hits taken and timed dodges. The sentinel resets three seconds after defeat, or immediately with Reset target. Use the top-left controls to choose Overworld/Dungeon camera and Modest/Powerful slash. Click to aim or press Space to cast ahead; scroll to zoom. Selecting an isolated material in the right panel switches to the diagnostic view. Click to cast a curved sword slash, drag over the ground fog to inject flow, and use W/A/S/D to move the player and its client-local simulation window. The right panel changes solver/source parameters live; resolution and particle-count changes rebuild GPU resources.

Other commands:

```powershell
npm run build
npm run preview
```

The Vite config uses its module-runner config loader because this workspace is inside OneDrive, where reparse-point metadata can confuse esbuild's optional config/dependency pre-bundle traversal.

## Current architecture

The Clearing now uses terrain-following ground mist rendered with a 24-step camera-ray march clipped against opaque scene depth. This replaces the horizontal ground-fog sheets and supports close dungeon views. Its muted woodland palette is an initial art-direction pass; the historical fire benchmark descriptions below remain separate.

The material selector now chooses independent solvers. Fog uses the fluid pipeline below. Sand, Snow and Grass each own two additional RGBA16F response textures: height offset, compaction, and bend. Only the selected solver advances; all ground response fields scroll with the player window. Sand has repose-threshold settling, Snow retains imprints, and Grass bends and recovers. Solid surfaces no longer sample fog density/velocity. Shared terrain sampling now drives ground height, Sand slopes, fog sheets, grass roots, actor placement and pointer hits. A continuous 140 m ground mesh extends beyond the 14 m response window; disturbances blend to passive terrain near its edge. Full granular transport and reference-matched detail remain on the roadmap.

At the default 256Â² resolution, seven ping-pong/temporary `RGBA16F` storage textures represent:

- two velocity fields (`RG`, cells/second)
- two scalar fields (`R` density, `G` temperature)
- two pressure fields (`R`)
- one temporary field (`R`, curl first and divergence afterward)

Each Fog frame executes:

1. update eight animated GPU source brushes
2. semi-Lagrangian velocity advection, dissipation, buoyancy, source and pointer injection
3. curl calculation
4. vorticity confinement
5. divergence calculation
6. configurable Jacobi pressure iterations
7. pressure-gradient subtraction
8. semi-Lagrangian density/temperature advection, dissipation/cooling and source injection
9. one GPU visualization-particle update

The particle state is three `vec4` storage buffers: position/age, velocity/lifetime, and size/seed/temperature/density. A Three.js `SpriteNodeMaterial` renders the same buffers directly, so there is no per-frame CPU readback or upload.

The full selected particle count remains simulated. A heat-aware, stable stochastic render fraction collapses redundant smoke sprites in the vertex stage while preserving hot flame particles; opacity compensation retains the plume body. A deterministic 16-variant cloud atlas is generated once at startup, giving the sprites irregular silhouettes and internal breakup for one texture lookup. The render-fraction control makes the overdraw/quality tradeoff directly benchmarkable. Scene-depth sampling softly fades billboards at opaque geometry instead of leaving hard intersections.

The public prototype surface is already close to the intended game API:

```ts
const fire = new FluidFire(scene, renderer, {
  resolution: 256,
  particleCount: 100_000,
});

fire.setPosition(x, y, z);
fire.addEmitter({
  position: new THREE.Vector3(0, 0.2, 0),
  radius: 0.2,
  density: 1,
  temperature: 1,
  velocity: new THREE.Vector3(0, 2, 0),
});
fire.update(dt);
```

This milestone intentionally supports one emitter. Multi-emitter arrays, moving obstacles and sparks are subsequent work, not a generic Niagara runtime. An optional eight-slice dynamic-fog preview now samples the transported density/temperature field directly; its final quality strategy and measurable acceptance criteria are tracked in [the implementation roadmap](./docs/ROADMAP.md).

## First benchmark result

The checked-in smoke test ran the default setup in headless Chrome on the local Intel WebGPU adapter at a 1424 Ã— 749 render surface:

| Configuration | Result |
|---|---:|
| Fluid | 256Â², 20 Jacobi iterations |
| Particles | 100,000 GPU sprites |
| Compute passes | 27/frame |
| GPU compute timestamp | 0.61 ms |
| GPU render timestamp | 9.83 ms |
| Observed frame rate | 60 FPS |

![Prototype benchmark](./fluid-fire.png)

These are a single-machine smoke-test result, not a general performance claim. Repeated production/development runs ranged from 0.61â€“0.96 ms compute and 7.4â€“9.8 ms render. The useful early signal is the ratio: transparent rendering cost was about an order of magnitude above compute, so overdraw is the first optimization target on this adapter. Timestamp queries are shown as `n/a` in the UI on adapters that do not expose the feature.

## Rendering/source pass

The next pass kept all 100,000 particles in the GPU simulation while rendering a stable 25% smoke subset, retaining hot flame particles as they transition through the emissive range. It also added the generated cloud atlas and eight animated GPU source brushes. On the same headless test setup this measured:

| Configuration | Result |
|---|---:|
| Fluid | 256Â², 20 Jacobi iterations |
| Simulated particles | 100,000 |
| Default smoke render fraction | 25% |
| Compute passes | 28/frame |
| GPU compute timestamp | 0.61 ms |
| GPU render timestamp | 7.89 ms |
| Observed frame rate | 60 FPS |

![Animated-source and overdraw pass](./fluid-fire-quality.png)

That is about a 20% render-time reduction from the original 9.83 ms capture on this adapter. The live render-fraction slider can restore all smoke particles or trade more of them for fill-rate headroom without rebuilding the simulation.

## Depth and dynamic-fog pass

Smoke and flame billboards now sample linear scene depth and fade over a configurable world-space distance near opaque geometry. The optional dynamic-fog preview renders eight depth-aware slices through the same transported density/temperature field, using exponential per-slice absorption and no CPU readback. Its absorption (extinction) and scattering tints are independent live controls, so volume thickness can be tuned without changing the smoke-light color.

A paired headless capture at 256Â² and 100,000 simulated particles measured:

| Dynamic fog | GPU compute | GPU render | FPS |
|---|---:|---:|---:|
| Disabled | 0.64 ms | 4.36 ms | 60 |
| Eight slices | 0.58 ms | 6.24 ms | 60 |
| Fog delta | â€” | +1.88 ms | â€” |

![Depth-aware particle pass](./fluid-fire-depth.png)

![Eight-slice dynamic-fog preview](./fluid-fire-fog.png)

The fog control now compares the original eight-slice baseline with a six-step, single-proxy-plane ray march. In the local headless 256Â²/100,000-particle smoke test at a 764 Ã— 429 surface, the slice path measured 6.84 ms GPU render time and the ray march 5.72 ms (about 16% lower). The ray march is therefore the default, while the slice path stays available for direct A/B comparison. This is an initial single-machine cost/behavior probe, not a production-wide performance claim.

## Verification

`npm run build` performs strict TypeScript checking and a production bundle. `tools/cdp-smoke.mjs` is the browser-side check used to reload the page through Chrome DevTools Protocol, wait for shader compilation, collect exceptions/console diagnostics, query the live metrics and optionally capture a screenshot.

