import { auditCanvasFrame } from './exposure-audit.js';
import { getLightInfluenceInfo } from './light-helper.js';

export function renderLightStudy({ studio, engine, light, analysisWidth = 256 } = {}) {
  if (!light?.isLight) return { ok: false, code: 'E_INVALID_LIGHT' };
  const raster = engine?.rasterRenderer;
  const canvas = engine?.renderer?.domElement;
  if (!raster?.renderFrame || !canvas) return { ok: false, code: 'E_UNSUPPORTED' };

  const lights = [];
  engine.scene.traverse((object) => {
    if (object.isLight) lights.push(object);
  });
  if (!lights.includes(light)) lights.push(light);
  const visibility = lights.map((object) => Boolean(object.visible));

  const capture = () => {
    raster.renderFrame({
      scene: engine.scene,
      camera: engine.camera,
      hideHelpers: true,
      delta: 0.016,
    });
    const exposure = auditCanvasFrame(canvas, { width: analysisWidth });
    const image = canvas.toDataURL('image/jpeg', 0.88);
    return { image, exposure };
  };

  try {
    const baseline = capture();
    for (const object of lights) object.visible = object !== light;
    const withoutTarget = capture();
    for (const object of lights) object.visible = object === light;
    light.visible = true;
    const isolated = capture();
    return {
      ok: baseline.exposure.ok && withoutTarget.exposure.ok && isolated.exposure.ok,
      light: {
        name: light.name,
        type: light.type,
        intensity: light.intensity,
        influence: getLightInfluenceInfo(light),
      },
      baseline,
      withoutTarget,
      isolated,
      deltaMeanLuma: baseline.exposure.ok && withoutTarget.exposure.ok
        ? baseline.exposure.meanLuma - withoutTarget.exposure.meanLuma
        : null,
    };
  } catch (error) {
    return { ok: false, code: error?.code || 'E_LIGHT_STUDY', message: error?.message || String(error) };
  } finally {
    for (let i = 0; i < lights.length; i++) lights[i].visible = visibility[i];
    engine.requestRender?.();
  }
}
