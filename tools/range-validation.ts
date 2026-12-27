import * as THREE from 'three/webgpu';
import { GroundMist, MistSurface } from '../src/index';

/** Diagnostic readback only: ground that enters the window has its mist at once, and the map beyond the window meets the window's own. */
export async function validateRange() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const n = 128;
  const size = 16;
  const half = THREE.DataUtils.fromHalfFloat;
  const read = (map: THREE.Texture, side: number) => (renderer.backend as any).copyTextureToBuffer(map, 0, 0, side, side, 0);
  const make = (x: number) => {
    const mist = new GroundMist(renderer, { render: false, resolution: n, width: size, depth: size, scrolling: true });
    mist.setAmbient(0.8);
    mist.setWind(new THREE.Vector3(0, 0, 0));
    mist.follow(new THREE.Vector3(x, 0, 0));
    mist.fill();
    mist.update(1 / 60);
    return mist;
  };
  const walked = make(0);
  const there = make(8);
  const surface = new MistSurface(renderer, walked, { render: false, resolution: 256, range: 64, rangeResolution: 512 });
  try {
    const mean = (raw: any) => { let sum = 0; for (let i = 0; i < n * n; i++) sum += half(raw[i * 4]); return sum / (n * n); };
    const spread = (raw: any) => { let low = 9, high = 0; for (let i = 0; i < n * n; i++) { low = Math.min(low, half(raw[i * 4])); high = Math.max(high, half(raw[i * 4])); } return high - low; };
    assert(spread(await read(walked.densityTexture, n)) > 0.1, 'The banks must vary, or nothing below proves anything');
    const first = mean(await read(walked.densityTexture, n));
    assert(first > 0.15, `The window must start full, not at ${first}`);
    // Half the window is new ground after this jump; it must look like a window that was always there.
    walked.follow(new THREE.Vector3(8, 0, 0));
    walked.update(1 / 60);
    const [a, b] = [await read(walked.densityTexture, n), await read(there.densityTexture, n)];
    let off = 0;
    for (let z = 4; z < n - 4; z++) for (let x = n / 2; x < n - 4; x++) off = Math.max(off, Math.abs(half(a[(z * n + x) * 4]) - half(b[(z * n + x) * 4])));
    assert(off < 0.08, `New ground differs from settled ground by ${off}`);

    const camera = new THREE.PerspectiveCamera();
    camera.updateMatrixWorld();
    surface.update(camera);
    const { map, far } = surface as any;
    const [near, wide] = [await read(map, 256), await read(far.map, 512)];
    const at = (raw: any, side: number, span: number, cx: number, x: number, z: number) => {
      const i = Math.floor(((x - cx) / span + 0.5) * side);
      const j = Math.floor((z / span + 0.5) * side);
      return half(raw[(j * side + i) * 4]);
    };
    // Along the rim both maps show the same resting mist; far out there is still some.
    let gap = 0, rim = 0, away = 0, count = 0;
    for (let t = -7; t <= 7; t += 0.1) {
      const [u, v] = [at(near, 256, size, 8, 8 + 7.9, t), at(wide, 512, far.size, far.center.value.x, 8 + 7.9, t)];
      gap += Math.abs(u - v); rim += v; count++;
      away += at(wide, 512, far.size, far.center.value.x, 8 + 22, t);
    }
    gap /= count; rim /= count; away /= count;
    assert(gap < 0.04, `The maps differ by ${gap} m at the rim`);
    assert(rim > 0.05 && away > 0.05, `Mist must lie at the rim (${rim}) and far beyond (${away})`);
    return { first, off, gap, rim, away };
  } finally { surface.dispose(); walked.dispose(); there.dispose(); renderer.dispose(); }
}
