import * as THREE from 'three/webgpu';
import { GroundMist, MistBarrier, mistBarrierGrid } from '../src/index';

/** Diagnostic readback only: mist fills the floors, none stands in the walls, and a burst stays on its side of one. */
export async function validateBarrier() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const n = 128;
  const size = 16;
  const barrier = new MistBarrier(mistBarrierGrid([{ minX: -6, minZ: -6, maxX: 6, maxZ: 6 }], [{ minX: -0.5, minZ: -6, maxX: 0.5, maxZ: 6 }]));
  try {
    const run = async (burst: boolean) => {
      const mist = new GroundMist(renderer, { render: false, resolution: n, width: size, depth: size, barrier, banks: { contrast: 0 } });
      mist.setAmbient(0.6);
      for (let i = 0; i < 180; i++) mist.update(1 / 60);
      if (burst) mist.force({ from: new THREE.Vector3(1.4, 0.3, 0), radius: 2.4, part: 1.4, clear: 0 });
      for (let i = 0; i < 40; i++) mist.update(1 / 60);
      const raw = await (renderer.backend as any).copyTextureToBuffer(mist.densityTexture, 0, 0, n, n, 0);
      mist.dispose();
      const cell = (m: number) => Math.round((m / size + 0.5) * n - 0.5);
      return (x: number, z: number) => THREE.DataUtils.fromHalfFloat(raw[(cell(z) * n + cell(x)) * 4]);
    };
    const calm = await run(false);
    const hit = await run(true);
    assert(calm(3, 0) > 0.4 && calm(-3, 0) > 0.4, 'Both rooms must fill');
    assert(calm(0, 0) === 0 && calm(7, 0) === 0, 'No mist in the wall or beyond the floor');
    assert(hit(1.4, 0) < calm(1.4, 0) * 0.5, 'The burst must clear its own side');
    let leak = 0;
    for (let z = -2; z <= 2; z += 0.25) for (let x = -3; x <= -0.8; x += 0.25) leak = Math.max(leak, Math.abs(hit(x, z) - calm(x, z)));
    assert(leak < 0.06, `The burst moved mist behind the wall by ${leak}`);
    return { rooms: [calm(3, 0), calm(-3, 0)], cleared: hit(1.4, 0), leak };
  } finally { barrier.dispose(); renderer.dispose(); }
}
