/**
 * One third-person scene, two ways to draw the same fluid: the ray-marched volume and the
 * displaced surface. M or a tap switches, C cycles the camera (behind, low, inside the mist).
 * `?mode=surface|volume` and `?camera=behind|low|inside` pick the first ones, `?terrain=hills` puts
 * it on a heightfield, and `?hold` stops the loop so a script can step it (`__fog.advance`, `__fog.draw`).
 */
import * as THREE from 'three/webgpu';
import { instanceIndex, mix, mx_fractal_noise_float, mx_noise_float, positionWorld, smoothstep, uv, vec3 } from 'three/tsl';
import { GroundMist, MistSurface, heightfieldTerrain } from './index';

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
const lantern = new THREE.Mesh(new THREE.SphereGeometry(0.07, 16, 12), new THREE.MeshBasicNodeMaterial({ color: '#dff4ff' }));
scene.add(lantern);

const mist = new GroundMist(renderer, { width: 26, depth: 26, height: 0.85, resolution: 192, center: new THREE.Vector2(0, 6), terrain });
mist.setAmbient(0.92);
mist.setBanks(0.5, 9);
mist.setLook({ billowSize: 2.8 });
mist.setLighting('#8b9cb8', '#ffe2c2', sun.position.clone().negate());
mist.setWind(new THREE.Vector3(0.3, 0, -0.1));
rocks.forEach(([x, z, r], i) => mist.setObstacle(`rock${i}`, new THREE.Vector3(x, 0, z), r * 0.8));
const surface = new MistSurface(renderer, mist, { segments: 200, resolution: 320, steps: Number(query.get("steps") ?? 40) });
surface.bounce.value.set('#8a5f3e');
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
  hud.textContent = `${mode === 'surface' ? 'Displaced surface' : 'Ray-marched volume (0.8.0)'} · M or tap: switch · C: camera`;
};
show(mode);
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'm') show(mode === 'surface' ? 'volume' : 'surface'); });
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'c') view = views[(views.indexOf(view) + 1) % views.length]!; });
addEventListener('pointerdown', () => show(mode === 'surface' ? 'volume' : 'surface'));

let t = 0;
let nextSlash = 4;
const velocity = new THREE.Vector3();
const before = new THREE.Vector3();
const path = (time: number, out: THREE.Vector3): THREE.Vector3 => out.set(Math.sin(time * 0.62) * 2.4, 0, 2.6 - Math.cos(time * 0.31) * 3.4);
path(0, before);
function advance(dt: number): void {
  t += dt;
  path(t, hero.position);
  velocity.subVectors(hero.position, before).divideScalar(dt);
  before.copy(hero.position);
  hero.rotation.y = Math.atan2(velocity.x, velocity.z);
  legs.forEach((leg, i) => { leg.rotation.x = Math.sin(t * 9 + i * Math.PI) * 0.45; });
  mist.mover('hero', hero.position, velocity, 0.6);
  if (t > nextSlash) {
    nextSlash = t + 4;
    const yaw = hero.rotation.y;
    mist.slash(hero.position.clone().add(new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(0.9)), yaw, 1.5, 0.5, 8, 0.22);
  }
  hero.position.y = terrain.sample(hero.position.x, hero.position.z);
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
(window as any).__fog = { mist, surface, renderer, camera, hero, advance, draw, show, look: (v: View) => { view = v; }, time: () => t };
