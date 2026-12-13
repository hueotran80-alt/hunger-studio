// Single-use, isolated IGES reader. Only a BREP string crosses the Worker boundary.
// Use the original OpenCascade.js build because the smaller STEP kernel omits IGES.
self.onmessage = async ({data}) => {
  try {
    const root = self.location.origin + '/vendor/iges-worker/';
    const { default: init } = await import(/* @vite-ignore */ root + 'opencascade.full.js');
    const response = await fetch(root + 'opencascade.full.wasm.gz');
    if (!response.ok) throw new Error('IGES module unavailable: HTTP ' + response.status);
    let wasmBinary = new Uint8Array(await response.arrayBuffer());
    // Some hosts already apply Content-Encoding: gzip.
    if (wasmBinary[0] === 31 && wasmBinary[1] === 139) {
      const stream = new Blob([wasmBinary]).stream().pipeThrough(new DecompressionStream('gzip'));
      wasmBinary = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    const oc = await init({wasmBinary});
    const reader = new oc.IGESControl_Reader_1();
    const progress = () => new oc.Message_ProgressRange_1();
    oc.FS.writeFile('/part.igs', typeof data === 'string' ? data : new Uint8Array(data));
    if (reader.ReadFile('/part.igs').value !== oc.IFSelect_ReturnStatus.IFSelect_RetDone.value ||
        !reader.TransferRoots(progress())) throw new Error('Cannot read IGES entities');
    const shape = reader.OneShape();
    if (shape.IsNull() || !oc.BRepTools.Write_3(shape, '/part.brep', progress())) {
      throw new Error('Cannot convert IGES to BREP');
    }
    self.postMessage({brep:oc.FS.readFile('/part.brep',{encoding:'utf8'})});
  } catch (error) {
    self.postMessage({error: error?.message || String(error)});
  } finally {
    self.close();
  }
};
