// A viewport borrows the authored camera and changes its framing to fit
// the pane. Do not turn those transient horizontal bounds into file data.
const framing = new WeakMap();

export function borrowCameraFrame(camera) {
  if (!framing.has(camera)) {
    const {left,right,aspect} = camera;
    framing.set(camera,camera.isOrthographicCamera ? {left,right} : {aspect});
  }
}

export function copyCameraFrame(camera, target) {
  const original = framing.get(camera);
  if (original) Object.assign(target,original);
}

export function returnCameraFrame(camera) {
  if (!framing.has(camera)) return;
  copyCameraFrame(camera,camera);
  framing.delete(camera);
  camera.updateProjectionMatrix();
}
