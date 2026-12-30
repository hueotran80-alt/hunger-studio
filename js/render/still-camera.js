import { OrthographicCamera, PerspectiveCamera } from 'three';

// Three's node renderer caches a directional/spot shadow by camera and
// animation frame. Independent stills can be requested inside the same frame.
// Give each one its own camera without advancing the editor's animation clock.
export function cameraForStill(source, renderer) {
  if (!renderer.isWebGPURenderer || !renderer.shadowMap?.enabled || source.isArrayCamera ||
      !(source.isPerspectiveCamera || source.isOrthographicCamera)) return source;

  source.updateWorldMatrix(true, false);
  const camera = source.isOrthographicCamera ? new OrthographicCamera() : new PerspectiveCamera();
  // Object3D.copy serializes userData. A camera rig can refer back to itself.
  const optical = Object.create(source);
  optical.userData = {};
  camera.copy(optical, false);
  camera.userData = { ...source.userData };
  camera.matrix.copy(source.matrixWorld);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  camera.matrixAutoUpdate = false;
  return camera;
}
