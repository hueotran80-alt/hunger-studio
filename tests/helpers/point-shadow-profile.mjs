// Browser-only, opt-in. Alternate camera motion with moving one point light.
// Measure actual WebGPU render/compute passes and CPU-to-fence time separately.
export async function profileRoom() {
  const r=engine.renderer, device=r.backend.device;
  if(!device.features.has('timestamp-query'))throw Error('GPU timestamps required');
  const raster=engine.rasterRenderer, scene=engine.scene;
  const source=app.cameraManager.getActiveCameraData();
  source.updateWorldMatrix(true,false);
  const cam=source.clone(false);
  cam.matrixAutoUpdate=true;
  source.matrixWorld.decompose(cam.position,cam.quaternion,cam.scale);
  cam.updateMatrixWorld(true);
  const lamps=sceneManager.getAllObjects().filter(o=>o.isPointLight);
  if(lamps.length!==2)throw Error('Expected two original point lights');
  const list=[...lamps];
  const querySet=device.createQuerySet({type:'timestamp',count:512});
  const size=512*8;
  const dst=device.createBuffer({size,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC});
  const read=device.createBuffer({size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const draw=r.render, encode=device.createCommandEncoder;
  const start=cam.position.clone(), x=lamps[0].position.x;
  const state={count:2,index:0};
  engine.stop();
  const post=raster.postProcessing;
  const prevCam=post.camera, prevScene=post.scene;
  post.updateCameraAndScene(cam,scene);
  const errors=[];
  const onError=event=>errors.push(event.error.message);
  device.addEventListener('uncapturederror',onError);
  async function step(moving,force,detail){
    const i=state.index++, labels=[], stages=[];
    cam.position.x=start.x+.04*Math.sin(.15*i);
    cam.updateMatrixWorld(true);
    if(moving)lamps[0].position.x=x+.07*Math.sin(.53*i);
    if(force)for(const light of list)light.shadow.needsUpdate=true;
    let label='other',stage='outside',quads=0,faces=0,inline=0;
    r.render=function(obj,camera,...args){
      const previous=label, outer=stage;
      if(obj.material?.name==='Point shadow depth resolve'){label='resolve';quads++}
      else if(list.some(l=>l.shadow.camera===camera)){
        label='point';faces++;
        const q=obj.children.find(o=>o.isQuadMesh && o.material?.name==='Point shadow depth resolve');
        if(q){
          if(!r.autoClear || !q.castShadow || q.material.allowOverride || q.material.colorWrite ||
             !q.material.vertexNode || !q.material.depthNode)throw Error('Invalid in-pass depth resolve');
          inline++;
        }
      }
      else label='other';
      if(detail)stage=label!=='other'?label:obj===scene?'scene':
        r.getRenderTarget()?.texture?.name || obj.material?.name || 'output';
      try{return draw.call(this,obj,camera,...args)}finally{label=previous;stage=outer}
    };
    device.createCommandEncoder=function(...args){
      const encoder=encode.apply(this,args);
      for(const op of ['beginRenderPass','beginComputePass']){
        const begin=encoder[op];
        encoder[op]=function(desc){
          const index=labels.length*2;
          if(index>=512||desc?.timestampWrites)throw Error('Unexpected timestamp usage');
          labels.push(label);
          if(detail)stages.push(op==='beginComputePass' ? stage+' (compute)' : stage);
          return begin.call(this,{...desc,timestampWrites:{querySet,beginningOfPassWriteIndex:index,endOfPassWriteIndex:index+1}});
        };
      }
      return encoder;
    };
    if(detail)performance.mark('room-start-'+i);
    const before=performance.now();
    try{raster.renderFrame({scene,camera:cam,hideHelpers:true})}
    finally{device.createCommandEncoder=encode;r.render=draw}
    const submitted=performance.now();
    if(detail)performance.mark('room-submit-'+i);
    if(list.some(l=>!l.castShadow || !l.shadow.map || l.shadow.map.width!==512))
      throw Error('Missing or resized point shadow');
    if(post.camera!==cam || Math.abs(cam.matrixWorld.elements[12]-cam.position.x)>1e-5)
      throw Error('Camera did not track the benchmark '+[post.camera?.id,cam.id,cam.matrixWorld.elements[12],cam.position.x]);
    await device.queue.onSubmittedWorkDone();
    const fenceMs=performance.now()-before;
    if(detail)performance.mark('room-fence-'+i);
    const end=encode.call(device);
    end.resolveQuerySet(querySet,0,labels.length*2,dst,0);
    end.copyBufferToBuffer(dst,0,read,0,size);
    device.queue.submit([end.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const ticks=new BigUint64Array(read.getMappedRange());
    const row={lights:state.count,moving,faces,quads,inline,fenceMs,cpuMs:submitted-before,passes:labels.length,point:0,resolve:0,other:0};
    // Submission order can differ from encoder creation order for nested passes.
    // The GPU clock has its own origin. Only subtract values on the same clock.
    let first=ticks[0], last=ticks[0];
    for(let j=0;j<labels.length;j++){
      const delta=Number(ticks[j*2+1]-ticks[j*2])/1e6;
      if(delta<0||delta>2000)throw Error('Invalid timestamp pair');
      row[labels[j]]+=delta;
      if(ticks[j*2]<first)first=ticks[j*2];
      if(ticks[j*2+1]>last)last=ticks[j*2+1];
    }
    row.gpuMs=row.point+row.resolve+row.other;
    row.spanMs=Number(last-first)/1e6;
    row.afterSubmitMs=fenceMs-row.cpuMs;
    row.frame=i;
    if(detail)row.timeline=stages.map((stage,j)=>[stage,Number(ticks[2*j]-first),Number(ticks[2*j+1]-first)]);
    read.unmap();
    if(errors.length||!row.gpuMs||!row.spanMs||row.afterSubmitMs<0||inline+quads>faces)
      throw Error('GPU profile error '+errors.join(','));
    return row;
  }
  window.roomProfile=async(count,n,offset,force=false,detail=false)=>{
    if(count===4&&list.length===2){
      for(const l of lamps){
        const extra=l.clone();
        extra.position.x*=-1;
        extra.name+=' mirror';
        extra.intensity*=.5;
        scene.add(extra);list.push(extra);
      }
      state.count=4;
    }
    const rows=[];
    for(let i=0;i<n;i++){
      const row=await step((offset+i)%2===1,force,detail);
      row.burst=offset;
      row.inBurst=i;
      rows.push(row);
      await new Promise(resolve=>setTimeout(resolve,120));
    }
    return rows;
  };
  window.finishRoomProfile=()=>{
    device.removeEventListener('uncapturederror',onError);
    cam.position.copy(start);lamps[0].position.x=x;
    for(const l of list.slice(2)){scene.remove(l);l.dispose()}
    post.updateCameraAndScene(prevCam,prevScene);
    querySet.destroy();read.destroy();dst.destroy();engine.start();
  };
  return {vendor:device.adapterInfo.vendor,viewport:[r.domElement.width,r.domElement.height],sizes:lamps.map(l=>l.shadow.mapSize.x)};
}
