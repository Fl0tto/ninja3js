/**
 * One third-person scene, two ways to draw the same fluid: the ray-marched volume and the
 * displaced surface. M or a tap switches, C cycles the camera (behind, low, inside the mist).
 * 1 to 4 cut, shoot, burst and spin; until then the actions take turns (`?act=cut|shoot|spin|burst|none` keeps to one).
 * `?range` gives them thick, even mist and a hero who stands still.
 * `?mode=surface|volume` and `?camera=behind|low|inside` pick the first ones, `?terrain=hills` puts
 * it on a heightfield, and `?hold` stops the loop so a script can step it (`__fog.advance`, `__fog.draw`).
 */
import * as THREE from 'three/webgpu';
import { instanceIndex, mix, mx_fractal_noise_float, mx_noise_float, positionWorld, smoothstep, uv, vec3 } from 'three/tsl';
import { GroundMist, MistSurface, heightfieldTerrain, type MistTouch } from './index';

const query = new URLSearchParams(location.search);
const canvas = document.querySelector<HTMLCanvasElement>('#stage')!;
const hud = document.querySelector<HTMLDivElement>('#hud')!;
const renderer = new THREE.WebGPURenderer({ canvas, antialias: true });
await renderer.init();
if (!GroundMist.isSupported(renderer)) {
  hud.textContent = 'This page needs WebGPU.';
  throw new Error('GroundMist needs the WebGPU backend');
}
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#5d6f86');
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
const sun = new THREE.DirectionalLight('#ffe2bd', 3.2);
sun.position.set(-7, 5, 5);
scene.add(sun, new THREE.HemisphereLight('#9fb6d8', '#6a5a48', 2.6));

const dirt = new THREE.MeshStandardNodeMaterial({ roughness: 0.95 });
const p = positionWorld.mul(vec3(1, 0, 1));
const patches = mx_fractal_noise_float(p.mul(0.35), 4);
const grit = mx_noise_float(p.mul(9)).mul(0.5).add(mx_noise_float(p.mul(23)).mul(0.5));
dirt.colorNode = mix(vec3(0.2, 0.125, 0.075), vec3(0.17, 0.18, 0.07), smoothstep(-0.05, 0.25, patches)).mul(grit.mul(0.9).add(1)) as any;
const hills = query.get('terrain') === 'hills';
const cells = 160;
const size = 80;
const terrain = heightfieldTerrain({
  columns: cells + 1, rows: cells + 1, minX: -size / 2, minZ: -size / 2, width: size, depth: size,
  heights: Float32Array.from({ length: (cells + 1) ** 2 }, (_, i) => {
    const x = ((i % (cells + 1)) / cells - 0.5) * size;
    const z = (Math.floor(i / (cells + 1)) / cells - 0.5) * size;
    return hills ? 0.9 * Math.sin(x * 0.55 + 0.6) * Math.cos(z * 0.42) + 0.35 * Math.sin(z * 0.8 + x * 0.3) : 0;
  }),
});
const ground = new THREE.PlaneGeometry(size, size, cells, cells).rotateX(-Math.PI / 2);
const vertices = ground.getAttribute('position') as THREE.BufferAttribute;
for (let i = 0; i < vertices.count; i++) vertices.setY(i, terrain.sample(vertices.getX(i), vertices.getZ(i)));
ground.computeVertexNormals();
scene.add(new THREE.Mesh(ground, dirt));
const stone = new THREE.MeshStandardNodeMaterial({ color: '#6d665c', roughness: 0.9 });
const rocks: [number, number, number][] = [[-2.6, 3.2, 0.55], [3.1, 5.4, 0.8], [-3.8, 7.4, 0.9], [2.3, 0.4, 0.4]];
for (const [x, z, r] of rocks) {
  const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), stone);
  rock.position.set(x, terrain.sample(x, z) + r * 0.35, z);
  rock.rotation.set(x, z, r);
  scene.add(rock);
}

/** A plain stand-in figure: legs, tunic, head, so the mist has feet to hide. */
const hero = new THREE.Group();
const part = (geometry: THREE.BufferGeometry, color: string, x: number, y: number): THREE.Mesh => {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardNodeMaterial({ color, roughness: 0.8 }));
  mesh.position.set(x, y, 0);
  hero.add(mesh);
  return mesh;
};
const legs = [part(new THREE.CapsuleGeometry(0.09, 0.42, 4, 10), '#6b4428', -0.13, 0.32), part(new THREE.CapsuleGeometry(0.09, 0.42, 4, 10), '#6b4428', 0.13, 0.32)];
part(new THREE.CylinderGeometry(0.2, 0.32, 0.72, 16), '#b0472f', 0, 0.92);
part(new THREE.SphereGeometry(0.21, 20, 14), '#d9a77c', 0, 1.47);
part(new THREE.SphereGeometry(0.225, 20, 14, 0, Math.PI * 2, 0, 1.7), '#3b2a22', 0, 1.5);
scene.add(hero);
/** The sword is a real pose in the world, hilt and tip, and that pose is all the mist gets to know. */
const sword = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.02, 1).translate(0, 0, 0.5), new THREE.MeshStandardNodeMaterial({ color: '#dfe8f2', roughness: 0.3, metalness: 0.6 }));
scene.add(sword);
const hilt = new THREE.Vector3();
const tip = new THREE.Vector3();
const lantern = new THREE.Mesh(new THREE.SphereGeometry(0.07, 16, 12), new THREE.MeshBasicNodeMaterial({ color: '#dff4ff' }));
scene.add(lantern);

const mist = new GroundMist(renderer, { width: 26, depth: 26, height: 0.85, resolution: 192, center: new THREE.Vector2(0, 6), terrain });
// `?range` is a firing range: thick, even mist and a hero who stands still, to judge the forces by.
const range = query.has('range');
mist.setAmbient(range ? 1 : 0.92);
mist.setBanks(range ? 0.12 : 0.5, 9);
mist.setLook({ billowSize: 2.8 });
mist.setLighting('#8b9cb8', '#ffe2c2', sun.position.clone().negate());
mist.setWind(new THREE.Vector3(0.3, 0, -0.1));
rocks.forEach(([x, z, r], i) => mist.setObstacle(`rock${i}`, new THREE.Vector3(x, 0, z), r * 0.8));
const surface = new MistSurface(renderer, mist, { segments: 200, resolution: 320, steps: Number(query.get("steps") ?? 40) });
surface.bounce.value.set('#8a5f3e');
surface.lift.value = Number(query.get('lift') ?? 0);
scene.add(mist.group, surface.group);

// Ordinary transparent effects: a halo round the lantern, and sparks that hang in and above the mist.
const halo = new THREE.SpriteNodeMaterial({ color: '#7fc4ff', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
const fade = smoothstep(0, 0.5, uv().sub(0.5).length()).oneMinus();
halo.opacityNode = fade.mul(fade).mul(0.55).mul(surface.veil()) as any;
const aura = new THREE.Sprite(halo);
aura.scale.setScalar(1.1);
aura.renderOrder = 6;
const SPARKS = 40;
const spark = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
spark.colorNode = mix(vec3(1, 0.75, 0.35), vec3(0.6, 1, 0.7), instanceIndex.toFloat().mul(0.37).fract()).mul(1.1) as any;
spark.opacityNode = surface.veil() as any;
const sparks = new THREE.InstancedMesh(new THREE.SphereGeometry(0.022, 8, 6), spark, SPARKS);
sparks.renderOrder = 6;
sparks.frustumCulled = false;
scene.add(aura, sparks);
const place = new THREE.Matrix4();

type View = 'behind' | 'low' | 'inside';
const views: View[] = ['behind', 'low', 'inside'];
let view: View = views.find((v) => v === query.get('camera')) ?? 'behind';
let mode: 'surface' | 'volume' = query.get('mode') === 'volume' ? 'volume' : 'surface';
const show = (next: typeof mode): void => {
  mode = next;
  mist.visible = mode === 'volume';
  surface.visible = mode === 'surface';
  hud.textContent = `${mode === 'surface' ? 'Displaced surface' : 'Ray-marched volume (0.8.0)'} · M or tap: switch · C: camera · 1–4: cut, shoot, burst, spin`;
};
show(mode);
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'm') show(mode === 'surface' ? 'volume' : 'surface'); });
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'c') view = views[(views.indexOf(view) + 1) % views.length]!; });
addEventListener('keydown', (e) => { const a = ACTIONS[Number(e.key) - 1]; if (a) { act(a); nextAction = Infinity; } });
addEventListener('pointerdown', () => show(mode === 'surface' ? 'volume' : 'surface'));

type Action = 'cut' | 'shoot' | 'spin' | 'burst';
const ACTIONS: Action[] = ['cut', 'shoot', 'burst', 'spin'];
/** What each thing does to the mist. A game would keep these beside its weapons and skills. */
const EDGE: MistTouch = { radius: 0.3, push: 0.22, part: 0.18, stir: 0.45, clear: 0.5, ragged: 0.9 };
const BULLET: MistTouch = { radius: 0.5, push: 0.1, part: 0.32, stir: 0.3, clear: 0.2, ragged: 0.6 };
const BURST: MistTouch = { radius: 2.6, part: 1.3, clear: 0.35, ragged: 0.7 };

let t = 0;
let nextAction = 2.6;
let turn = 0;
/** The running swing: seconds since it began, its length, and the blade's directions relative to the facing. */
let stroke: { age: number; length: number; from: number; to: number; yaw: number } | null = null;
const bullets = Array.from({ length: 6 }, (_, i) => {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), new THREE.MeshBasicNodeMaterial({ color: '#fff2d8' }));
  const glow = new THREE.Sprite(boltGlow());
  glow.scale.setScalar(0.9);
  glow.renderOrder = 6;
  mesh.add(glow);
  mesh.visible = false;
  scene.add(mesh);
  return { key: `bullet${i}`, mesh, velocity: new THREE.Vector3(), life: 0 };
});
function boltGlow(): THREE.SpriteNodeMaterial {
  const material = new THREE.SpriteNodeMaterial({ color: '#ffb35c', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  material.opacityNode = fade.mul(fade).mul(0.8).mul(surface.veil()) as any;
  return material;
}
let volley = 0;
let nextShot = 0;

function act(action: Action): void {
  const yaw = hero.rotation.y;
  if (action === 'cut') stroke = { age: 0, length: 0.2, from: -1.5, to: 1.3, yaw };
  else if (action === 'spin') stroke = { age: 0, length: 0.5, from: -0.6, to: Math.PI * 2 - 0.2, yaw };
  else if (action === 'shoot') volley = 3;
  else mist.force({ ...BURST, from: hero.position.clone().setY(hero.position.y + 0.3) });
}

/** Moves the sword and the bullets, and tells the mist where they are. */
function fight(dt: number): void {
  const yaw = stroke?.yaw ?? hero.rotation.y;
  const share = stroke ? Math.min(stroke.age / stroke.length, 1) : 0;
  const eased = share * share * (3 - 2 * share);
  // At rest the sword is held up at the right shoulder; a swing dips to knee height in the middle.
  const angle = yaw + (stroke ? THREE.MathUtils.lerp(stroke.from, stroke.to, eased) : -1.5);
  const dip = stroke ? 1.05 - 0.75 * Math.sin(Math.PI * Math.min(share * 1.15, 1)) : 1.05;
  const { x, y, z } = hero.position;
  hilt.set(x + Math.sin(angle) * 0.45, y + dip, z + Math.cos(angle) * 0.45);
  const reach = stroke ? 1.75 : 0.8;
  tip.set(x + Math.sin(angle) * reach, y + (stroke ? dip - 0.1 : 2.05), z + Math.cos(angle) * reach);
  sword.position.copy(hilt);
  sword.lookAt(tip);
  sword.scale.z = hilt.distanceTo(tip);
  if (stroke) {
    mist.blade('sword', hilt, tip, EDGE);
    stroke.age += dt;
    if (stroke.age > stroke.length + 0.12) { stroke = null; mist.endTrack('sword'); }
  }

  nextShot -= dt;
  if (volley > 0 && nextShot <= 0) {
    const bullet = bullets.find((b) => b.life <= 0);
    if (bullet) {
      const spread = hero.rotation.y + (volley - 2) * 0.22;
      bullet.velocity.set(Math.sin(spread) * 15, 0, Math.cos(spread) * 15);
      bullet.mesh.position.set(x + Math.sin(spread) * 0.5, y + 0.62, z + Math.cos(spread) * 0.5);
      bullet.life = 0.8;
      bullet.mesh.visible = true;
    }
    volley -= 1;
    nextShot = 0.14;
  }
  for (const bullet of bullets) {
    if (bullet.life <= 0) continue;
    mist.trail(bullet.key, bullet.mesh.position, BULLET);
    bullet.life -= dt;
    bullet.mesh.position.addScaledVector(bullet.velocity, dt);
    bullet.mesh.position.y = terrain.sample(bullet.mesh.position.x, bullet.mesh.position.z) + 0.62;
    if (bullet.life <= 0) { bullet.mesh.visible = false; mist.endTrack(bullet.key); }
  }
}

const velocity = new THREE.Vector3();
const before = new THREE.Vector3();
const path = (time: number, out: THREE.Vector3): THREE.Vector3 => out.set(Math.sin(time * 0.62) * 2.4, 0, 2.6 - Math.cos(time * 0.31) * 3.4);
path(0, before);
function advance(dt: number): void {
  t += dt;
  path(range ? 0 : t, hero.position);
  velocity.subVectors(hero.position, before).divideScalar(dt);
  before.copy(hero.position);
  if (velocity.lengthSq() > 1e-6) hero.rotation.y = Math.atan2(velocity.x, velocity.z);
  legs.forEach((leg, i) => { leg.rotation.x = range ? 0 : Math.sin(t * 9 + i * Math.PI) * 0.45; });
  mist.mover('hero', hero.position, velocity, 0.6);
  hero.position.y = terrain.sample(hero.position.x, hero.position.z);
  if (t > nextAction) {
    nextAction = t + 1.8;
    const only = query.get('act');
    if (only !== 'none') act(ACTIONS.find((a) => a === only) ?? ACTIONS[turn++ % ACTIONS.length]!);
  }
  fight(dt);
  lantern.position.set(hero.position.x + 0.9 + Math.sin(t * 1.7) * 0.15, hero.position.y + 1.15 + Math.sin(t * 2.3) * 0.12, hero.position.z + 0.5);
  aura.position.copy(lantern.position);
  for (let i = 0; i < SPARKS; i++) {
    const x = ((i * 0.618) % 1) * 9 - 4.5 + Math.sin(t * 0.5 + i) * 0.3;
    const z = ((i * 0.381) % 1) * 9 - 1 + Math.cos(t * 0.4 + i * 2) * 0.3;
    sparks.setMatrixAt(i, place.makeTranslation(x, terrain.sample(x, z) + 0.65 + Math.sin(t * 0.7 + i * 1.3) * 0.6, z));
  }
  sparks.instanceMatrix.needsUpdate = true;
  mist.setPointLight(0, lantern.position, '#8fd0ff', 1.1, 2.6);
  mist.update(dt);
}
function draw(): void {
  const { x, y, z } = hero.position;
  const from = { behind: [x * 0.6, y + 4.1, z - 5.2], low: [x + 1.6, y + 1.15, z - 3.4], inside: [x + 0.9, terrain.sample(x + 0.9, z - 2.6) + 0.35, z - 2.6] }[view];
  camera.position.set(from[0]!, from[1]!, from[2]!);
  camera.lookAt(x * (view === 'behind' ? 0.8 : 1), y + (view === 'behind' ? 0.5 : 0.8), z + 1.3);
  camera.updateMatrixWorld();
  if (mode === 'surface') surface.update(camera);
  renderer.render(scene, camera);
}
const resize = (): void => {
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
};
addEventListener('resize', resize);
resize();
if (!query.has('hold')) {
  let last = performance.now();
  renderer.setAnimationLoop((now: number) => {
    advance(Math.min(1 / 30, Math.max(1 / 240, (now - last) / 1000)));
    last = now;
    draw();
  });
}
(window as any).__fog = { mist, surface, renderer, camera, hero, advance, draw, show, act, look: (v: View) => { view = v; }, time: () => t };
