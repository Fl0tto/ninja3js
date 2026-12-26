import * as THREE from 'three/webgpu';
import { GroundMist, type MistTouch } from '../src/index';

/** Diagnostic readback only: forces lose no mist, look the same at any frame rate, leave no gaps and respect height. */
export async function validateForces() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const n = 128;
  const size = 16;
  const cell = (metres: number) => Math.round((metres / size + 0.5) * n - 0.5);
  const run = async (fps: number, settle: number, act: (mist: GroundMist, t: number) => void, seconds: number) => {
    const mist = new GroundMist(renderer, { render: false, resolution: n, width: size, depth: size, dissipation: 1, vorticity: 0, banks: { contrast: 0 }, recovery: { ambient: 1e6 } });
    const read = async () => {
      const raw = await (renderer.backend as any).copyTextureToBuffer(mist.densityTexture, 0, 0, n, n, 0);
      return Float32Array.from({ length: n * n }, (_, i) => THREE.DataUtils.fromHalfFloat(raw[i * 4]));
    };
    mist.setAmbient(0.6);
    for (let i = 0; i < 180; i++) mist.update(1 / 60);
    const before = await read();
    for (let i = 0; i < Math.round(seconds * fps); i++) {
      act(mist, (i + 1) / fps);
      mist.update(1 / fps);
    }
    for (let i = 0; i < Math.round(settle * fps); i++) mist.update(1 / fps);
    const after = await read();
    mist.dispose();
    return { before, after };
  };
  const at = new THREE.Vector3();
  const bullet = (speed: number, y: number, touch: MistTouch) => (mist: GroundMist, t: number) => mist.trail('bullet', at.set(-5 + speed * t, y, 0), touch);
  const sum = (a: Float32Array) => a.reduce((s, v) => s + v, 0);
  const change = (r: { before: Float32Array; after: Float32Array }) => r.after.map((v, i) => v - r.before[i]!);
  const size1 = (a: Float32Array) => a.reduce((s, v) => s + Math.abs(v), 0);
  const smooth: MistTouch = { radius: 0.6, part: 0.4, ragged: 0 };
  try {
    const slow = await run(30, 0.6, bullet(10, 0.4, smooth), 1);
    const quick = await run(120, 0.6, bullet(10, 0.4, smooth), 1);
    const lost = Math.abs(sum(slow.after) / sum(slow.before) - 1);
    assert(lost < 0.005, `A force changed the amount of mist by ${(lost * 100).toFixed(2)}%`);
    const a = change(slow);
    const b = change(quick);
    const differs = size1(a.map((v, i) => v - b[i]!)) / Math.max(size1(a), size1(b));
    assert(size1(a) > 20, 'A bullet must part the mist');
    assert(differs < 0.25, `30 and 120 frames per second differ by ${(differs * 100).toFixed(0)}%`);

    const fast = await run(30, 0.3, bullet(75, 0.4, smooth), 4 / 30);
    const lane = Array.from({ length: cell(3) - cell(-1) }, (_, i) => fast.after[cell(0) * n + cell(-1) + i]!);
    const least = Math.min(...lane);
    const most = Math.max(...lane);
    assert(most < 0.45, `A fast bullet left mist standing in its lane: ${most.toFixed(2)}`);

    const high = await run(60, 0.3, bullet(10, 2.5, smooth), 0.8);
    assert(size1(change(high)) < 0.5, 'A bullet high above the mist must not touch it');
    const over = await run(60, 0.6, bullet(10, 1.05, smooth), 1);
    assert(size1(change(over)) > 5 && size1(change(over)) < size1(a) * 0.95, 'A bullet skimming the mist must touch it less than one inside it');

    const swing = await run(60, 0.4, (mist, t) => { if (t < 1.5 / 60) mist.swing({ center: new THREE.Vector3(), from: -1, to: 1, reach: 2, radius: 0.35, push: 0.4, part: 0.2, clear: 0.5, ragged: 0 }); }, 0.3);
    const cut = change(swing);
    const near = (x: number, z: number) => cut[cell(z) * n + cell(x)]!;
    assert(near(0, 1.5) < -0.15 && Math.abs(near(0, -1.5)) < 0.03, `A swing cuts in front, not behind: ${near(0, 1.5)}, ${near(0, -1.5)}`);
    return { lost, differs, moved: size1(a), lane: [least, most], over: size1(change(over)), swing: near(0, 1.5) };
  } finally { renderer.dispose(); }
}
