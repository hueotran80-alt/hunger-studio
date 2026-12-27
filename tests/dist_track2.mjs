// Run against the bundled Workers on a real cross-origin isolated page.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export async function verifyTrack2(check, tab) {
  await check('Production STEP, BREP and IGES via command registry', async () => {
    const fixture = fs.readFileSync(new URL('./fixtures/box-10mm.igs', import.meta.url),'base64');
    const state = await tab.evalJs(`(async () => {
      const igesLoaded = () => performance.getEntriesByType('resource').some(e=>e.name.includes('iges-worker'));
      const registry = app.commandRegistry;
      const load = file => registry.executeCommand('cad.import_step',file);
      const box = new THREE.Mesh(new THREE.BoxGeometry(2,3,4));
      box.scale.x = 2;
      const step = await exporter.exportCADStep(box,{download:false});
      const part = await load(new File([step],'part.stp'));
      const brep = await load(new File([part.geometry.userData.occtBrep],'part.brep'));
      if (igesLoaded()) throw new Error('IGES worker loaded before IGES import');
      const iges = await load(new File([atob('${fixture}')],'part.iges'));
      const size = m => m.geometry.boundingBox.getSize(new THREE.Vector3()).toArray().map(x=>+x.toFixed(4));
      const metres = new THREE.Mesh(new THREE.BoxGeometry(.01,.01,.01));
      metres.geometry.computeBoundingBox();
      app.sceneManager.select(iges);
      const exported = await registry.executeCommand('cad.export_step',app,{download:false});
      const again = await load(new File([exported],'from-iges.step'));
      const {buffer} = await exporter.exportGLTF(iges,{download:false,quiet:true});
      const {GLTFLoader} = await exporter._loadAddon('loaders/GLTFLoader.js');
      const {scene} = await new GLTFLoader().parseAsync(buffer,'');
      const worldSize = mesh => new THREE.Box3().setFromObject(mesh,true).getSize(new THREE.Vector3())
        .toArray().map(x=>+x.toFixed(6));
      return [size(part),size(brep),worldSize(iges),worldSize(metres),worldSize(again),worldSize(scene),!!iges.geometry.userData.occtBrep];
    })()`);
    const tenMm = [0.01,0.01,0.01];
    assert.deepEqual(state, [[4,3,4],[4,3,4],tenMm,tenMm,tenMm,tenMm,true]);
  });

  await check('Production character modifiers retain morphs, weights and working bones', async () => {
    const state = await tab.evalJs(`(async () => {
      const root = await mocapUI._loadPresetCharacter('models/Mannequin_CC0.glb','Probe',{autoApply:false});
      let ref;
      root.traverse(m => {
        if (m.isSkinnedMesh && (!ref || ref.geometry.attributes.position.count < m.geometry.attributes.position.count)) ref=m;
      });
      const check = m => {
        const g=m.geometry, n=g.attributes.position.count;
        const morphs=g.morphAttributes.position;
        const weights=g.attributes.skinWeight;
        for (let i=0;i<n;i++) {
          const sum=weights.getX(i)+weights.getY(i)+weights.getZ(i)+weights.getW(i);
          if (!(Math.abs(sum-1)<0.01)) return false;
        }
        return g.attributes.skinIndex?.count===n && g.attributes.skinWeight?.count===n &&
          morphs?.length===8 && morphs.every(a=>a.count===n) &&
          m.applyBoneTransform(0,new THREE.Vector3()).toArray().every(Number.isFinite);
      };
      const results = [check(ref)];
      for(const kind of ['decimate','subdivision']){
        const m=ref.clone();
        m.geometry=ref.geometry.clone();
        await studio.modifiers.add(kind,kind==='decimate'?{ratio:0.45}:{levels:1},m);
        results.push(check(m));
        await studio.modifiers.bake(0,m);
        results.push(check(m));
      }
      return results;
    })()`);
    assert.deepEqual(state, [true,true,true,true,true]);
    assert.deepEqual(tab.exceptions,[]);
    assert.deepEqual(tab.httpErrors,[]);
    assert.deepEqual(tab.blocked,[]);
  });
}
