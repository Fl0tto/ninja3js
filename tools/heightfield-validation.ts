import * as THREE from 'three/webgpu';
import { attributeArray, Fn, instanceIndex } from 'three/tsl';
import { heightfieldTerrain, type HeightGrid } from '../src/HeightfieldTerrain';

/** Diagnostic readback only: the GPU sampler must match the CPU one, also after the grid is replaced. */
export async function validateHeightfield() {
  const renderer = new THREE.WebGPURenderer();
  await renderer.init();
  const assert = (ok: boolean, message: string) => { if (!ok) throw new Error(message); };
  const grid = (columns: number, rows: number, base: number, relief: number): HeightGrid => ({
    columns, rows, minX: -30, minZ: 12, width: 50, depth: 35,
    heights: Float32Array.from({ length: columns * rows }, (_, i) => base + relief * Math.sin((i % columns) * 0.7) * Math.cos(Math.floor(i / columns) * 0.45)),
  });
  const terrain = heightfieldTerrain(grid(33, 21, 0, 4));
  const count = 2048;
  const points = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    // Includes points outside the grid, where the edge heights continue.
    points[i * 2] = -40 + 70 * ((i * 0.754877) % 1);
    points[i * 2 + 1] = 2 + 55 * ((i * 0.56984) % 1);
  }
  const input = attributeArray(points, 'vec2');
  const output = attributeArray(count, 'float');
  const kernel = (Fn(() => { (output.element(instanceIndex) as any).assign(terrain.node(input.element(instanceIndex))); }) as any)().compute(count);
  const worst = async () => {
    renderer.compute(kernel);
    const gpu = new Float32Array(await renderer.getArrayBufferAsync(output.value as any));
    let error = 0;
    for (let i = 0; i < count; i++) error = Math.max(error, Math.abs(gpu[i]! - terrain.sample(points[i * 2]!, points[i * 2 + 1]!)));
    return error;
  };
  try {
    const first = await worst();
    assert(first < 0.02, `GPU and CPU heights differ by ${first} m`);
    // Same size (texture updated in place), then another size at altitude (texture replaced); same kernel.
    terrain.set(grid(33, 21, 5, 1));
    const edited = await worst();
    assert(edited < 0.02, `After an edit the heights differ by ${edited} m`);
    terrain.set(grid(70, 40, 1800, 4));
    const replaced = await worst();
    assert(replaced < 0.02, `After a new grid the heights differ by ${replaced} m`);
    terrain.set(grid(70, 40, 0, 900));
    const mountains = await worst();
    assert(mountains < 0.02, `On 1800 m of relief the heights differ by ${mountains} m`);
    terrain.set(grid(70, 40, 1800, 4));
    assert(Math.abs(terrain.sample(-30, 12) - 1800) < 0.001, 'The first sample must sit on the grid origin');
    const [low, high] = terrain.boundsWithin(-10, 20, 0, 30);
    for (let x = -10; x <= 0; x += 0.37) for (let z = 20; z <= 30; z += 0.37) {
      const height = terrain.sample(x, z);
      assert(height >= low - 1e-3 && height <= high + 1e-3, 'Window bounds must contain every height inside');
    }
    let rejected = false;
    try { terrain.set({ ...grid(4, 4, 0, 1), heights: [1, 2, 3] }); } catch { rejected = true; }
    assert(rejected, 'A grid of the wrong length must be rejected');
    return { worstErrorMetres: { first, edited, replaced, mountains } };
  } finally { terrain.dispose(); renderer.dispose(); }
}
