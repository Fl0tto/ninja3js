import * as THREE from 'three/webgpu';
import { GroundMist } from '../src/index';

/** Diagnostic readback only: plants lean away from what hits or stands on them, alike at any frame rate, keep their place when the window moves, and rise again. */
export async function validateBend() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const n = 128, size = 16;
  const run = async (fps: number, seconds: number, act: (mist: GroundMist, step: number) => void) => {
    const mist = new GroundMist(renderer, { render: false, resolution: n, width: size, depth: size, scrolling: true, bend: true, banks: { contrast: 0 } });
    for (let i = 0; i < Math.round(seconds * fps); i++) { act(mist, i); mist.update(1 / fps); }
    const raw = await (renderer.backend as any).copyTextureToBuffer(mist.bend!.texture, 0, 0, n, n, 0);
    const c = mist.center.clone();
    mist.dispose();
    return (x: number, z: number): [number, number, number] => {
      const i = Math.round(((z - c.y) / size + 0.5) * n - 0.5) * n + Math.round(((x - c.x) / size + 0.5) * n - 0.5);
      return [0, 1, 2].map((k) => THREE.DataUtils.fromHalfFloat(raw[i * 4 + k])) as [number, number, number];
    };
  };
  const origin = new THREE.Vector3(0, 0.2, 0);
  const burst = (mist: GroundMist, step: number) => { if (step === 0) mist.force({ from: origin, radius: 2.5, part: 1, ragged: 0 }); };
  const seen: Record<string, unknown> = {};
  try {
    const hit = await run(60, 0.25, burst);
    const [right, left] = [hit(0.8, 0), hit(-0.8, 0)];
    seen.burst = { right, left };
    assert(right[0] > 0.6 && left[0] < -0.6, 'A burst must lay plants outward');
    assert(right[2] > 0.3, 'A hit must set plants rustling');
    assert(Math.hypot(...hit(6, 0).slice(0, 2) as [number, number]) < 0.05, 'A burst must not reach far beyond itself');

    const rates = await Promise.all([30, 120].map((fps) => run(fps, 0.4, burst)));
    const [slow, quick] = rates.map((r) => r(0.8, 0)[0]);
    seen.rates = [slow, quick];
    assert(Math.abs(slow! - quick!) < 0.2 * quick!, `30 and 120 frames per second lean ${slow!.toFixed(2)} and ${quick!.toFixed(2)}`);

    const later = await run(60, 6, burst);
    seen.later = later(0.8, 0);
    assert(Math.abs(later(0.8, 0)[0]) < 0.1, 'Plants must rise again');

    const stood = await run(60, 0.5, (mist) => mist.press(origin, 0.8));
    seen.stood = stood(0.3, 0);
    assert(stood(0.3, 0)[0] > 0.8 && stood(-0.3, 0)[0] < -0.8, 'Plants must lean out from under a body');

    // Ten steps a second at a run: one path parted to both sides, combed nowhere backwards.
    const foot = new THREE.Vector3(), was = new THREE.Vector3();
    const ran = await run(10, 0.6, (mist, step) => { was.copy(foot); foot.set(-3 + step * 0.9, 0, 0); mist.press(foot, 0.75, 1, step ? was : foot); });
    const path = [-2.6, -2.2, -1.8, -1.4, -1, -0.6, -0.2].map((x) => ran(x, 0.3));
    seen.ran = path.map((p) => p.slice(0, 2).map((v) => +v.toFixed(2)));
    assert(path.every((p) => p[1] > 0.3 && p[0] > -0.1), 'A runner must leave one parted path');

    // The window walks off to one side: what was laid over stays where it was in the world.
    const walk = new THREE.Vector3();
    const moved = await run(60, 0.5, (mist, step) => { burst(mist, step); mist.follow(walk.set(step * 0.12, 0, 0)); });
    seen.moved = moved(0.8, 0);
    assert(moved(0.8, 0)[0] > 0.5 && moved(-0.8, 0)[0] < -0.5, 'A lean must keep its place in the world');
    return seen;
  } finally { renderer.dispose(); }
}
