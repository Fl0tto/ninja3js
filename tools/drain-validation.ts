import * as THREE from 'three/webgpu';
import { GroundMist, heightfieldTerrain } from '../src/index';

/** Diagnostic readback only: mist runs downhill, none is lost on the way, and a hollow stops filling. */
export async function validateDrain() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const n = 64;
  const size = 16;
  const bowl = (dip: number) => heightfieldTerrain({
    columns: 65, rows: 65, minX: -8, minZ: -8, width: size, depth: size,
    heights: Float32Array.from({ length: 65 * 65 }, (_, i) => dip * (((i % 65) / 32 - 1) ** 2 + (Math.floor(i / 65) / 32 - 1) ** 2)),
  });
  const run = async (dip: number, seconds: number, poolLimit?: number) => {
    const terrain = bowl(dip);
    const mist = new GroundMist(renderer, { render: false, resolution: n, width: size, depth: size, terrain, dissipation: 1, drain: 1, vorticity: 0 });
    if (poolLimit) mist.solver.setDrain(1, poolLimit);
    const read = async () => {
      const raw = await (renderer.backend as any).copyTextureToBuffer(mist.densityTexture, 0, 0, n, n, 0);
      let mass = 0;
      let radius = 0;
      let peak = 0;
      for (let i = 0; i < n * n; i++) {
        const density = THREE.DataUtils.fromHalfFloat(raw[i * 4]);
        mass += density;
        radius += density * Math.hypot((i % n) + 0.5 - n / 2, Math.floor(i / n) + 0.5 - n / 2) * (size / n);
        peak = Math.max(peak, density);
      }
      return { mass, radius: radius / mass, peak };
    };
    const slot = mist.emit(new THREE.Vector3(3, 0, 0), 2, 1);
    for (let i = 0; i < 60; i++) mist.update(1 / 60);
    mist.clearEmit(slot);
    mist.update(1 / 60);
    const before = await read();
    for (let i = 0; i < seconds * 60; i++) mist.update(1 / 60);
    const after = await read();
    mist.dispose();
    terrain.dispose();
    return { before, after };
  };
  try {
    const hollow = await run(4, 8);
    const full = await run(4, 8, 0.5);
    const hill = await run(-1, 1);
    const flat = await run(0, 8);
    const lost = Math.abs(hollow.after.mass / hollow.before.mass - 1);
    assert(lost < 0.03, `Draining changed the amount of mist by ${(lost * 100).toFixed(1)}%`);
    assert(hollow.after.radius < hollow.before.radius * 0.6, 'Mist must collect at the bottom of a bowl');
    // Unlimited, this bowl reaches about 0.69; with a limit of 0.5 it must stop there.
    assert(hollow.after.peak > 0.6 && full.after.peak < 0.505 && full.after.radius < full.before.radius - 0.3, `A hollow must stop filling at its limit, reached ${full.after.peak}`);
    // The patch sits 3 m out, where the hill falls about 0.09, so 1 m/s per unit slope moves it about 0.09 m.
    const slid = hill.after.radius - hill.before.radius;
    assert(slid > 0.06 && slid < 0.12, `Mist slid ${slid} m off the hill, expected about 0.09`);
    assert(Math.abs(flat.after.radius - flat.before.radius) < 0.001 && Math.abs(flat.after.mass / flat.before.mass - 1) < 0.001, 'Mist on level ground must stay put');
    return { lost, hollow, full, hill, flat };
  } finally { renderer.dispose(); }
}
