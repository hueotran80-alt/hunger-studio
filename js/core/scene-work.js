import { assertNotAborted } from './scene-geometry-narrowphase.js';

// Both callers consume the same calculations. The prompt uses a small fixed
// budget. Public diagnostics also return control to input and transport tasks.
export function finishSceneWork(iterator) {
  let step;
  do { step = iterator.next(); } while (!step.done);
  return step.value;
}

export async function runSceneWork(iterator, ctx) {
  const signal = ctx.execCtx?.signal;
  let sliceStart = performance.now();
  for (;;) {
    assertNotAborted(signal);
    ctx.assertActive?.();
    const step = iterator.next();
    if (performance.now() - sliceStart >= 6) {
      await new Promise(resolve => setTimeout(resolve, 0));
      assertNotAborted(signal);
      ctx.assertActive?.();
      sliceStart = performance.now();
    }
    if (step.done) return step.value;
  }
}
