import { Vector3 } from 'three';
import { getLang } from '../core/i18n.js';
import { printPlacement, printVertex } from '../exporters/threemf-exporter.js';
import { PRINT_TOLERANCE_MM } from '../exporters/print-cad.js';

const mm = x => Number(x.toPrecision(5)).toString();

// Triangles from different walls/holes can intersect in the projection.
// Sorting them by their centre gives spurious cuts along otherwise flat beds.
function surface(ctx, plan, layout, project) {
  if (plan.parts.reduce((n,p) => n + p.indices.length, 0) > 180000) return false;
  const { width, height } = ctx.canvas;
  const image = ctx.getImageData(0,0,width,height);
  const depth = new Float32Array(width*height).fill(-Infinity);
  const u = new Vector3(), v = new Vector3();
  const light = new Vector3(-.32,-.55,.77).normalize();
  let budget = width * height * 80;
  for (const part of plan.parts) {
    const vertices = [], screen = [];
    for (let i=0; i<part.positions.length; i+=3) {
      const p = printVertex(part,i,layout,new Vector3());
      vertices.push(p);
      const [x,y,z] = project(p);
      screen.push([2*x-.5,2*y-.5,z]);
    }
    for (let i=0; i<part.indices.length; i+=3) {
      const ia = part.indices[i], ib = part.indices[i+1], ic = part.indices[i+2];
      const [x0,y0,z0] = screen[ia], [x1,y1,z1] = screen[ib], [x2,y2,z2] = screen[ic];
      const ax = x1-x0, ay = y1-y0, bx = x2-x0, by = y2-y0, det = ax*by - ay*bx;
      if (Math.abs(det) < 1e-9) continue;
      const left = Math.max(0,Math.ceil(Math.min(x0,x1,x2)));
      const right = Math.min(width-1,Math.floor(Math.max(x0,x1,x2)));
      const top = Math.max(0,Math.ceil(Math.min(y0,y1,y2)));
      const bottom = Math.min(height-1,Math.floor(Math.max(y0,y1,y2)));
      if (right < left || bottom < top) continue;
      budget -= (right-left+1)*(bottom-top+1);
      if (budget < 0) return false;
      const normal = u.subVectors(vertices[ib],vertices[ia]).cross(v.subVectors(vertices[ic],vertices[ia])).normalize();
      const shade = .48 + .52 * Math.max(0, normal.dot(light) * (part.reverse ? -1 : 1));
      // STL describes bare triangles. Only 3MF carries per-face materials.
      const hex = plan.baseMaterials ? plan.baseMaterials[part.materialIds[i/3]].color : '#a5b4c5';
      const [r,g,b] = [1,3,5].map(j => (32 + parseInt(hex.slice(j,j+2),16)*.87)*shade);
      for (let y=top; y<=bottom; y++) for (let x=left; x<=right; x++) {
        const s = ((x-x0)*by - (y-y0)*bx)/det;
        const t = ((y-y0)*ax - (x-x0)*ay)/det;
        if (s < -1e-8 || t < -1e-8 || s+t > 1.00000001) continue;
        const z = z0+s*(z1-z0)+t*(z2-z0), k = y*width+x;
        if (z <= depth[k]) continue;
        depth[k] = z;
        image.data[k*4] = r;
        image.data[k*4+1] = g;
        image.data[k*4+2] = b;
        image.data[k*4+3] = 255;
      }
    }
  }
  ctx.putImageData(image,0,0);
  return true;
}

// A small CPU preview, projected directly from the captured print geometry.
// No temporary scene, extra GPU context, or changes to the viewport camera.
function draw(canvas, plan, layout) {
  const ctx = canvas.getContext('2d');
  const { min, size } = layout;
  const w = canvas.width / 2, h = canvas.height / 2;
  const x = min.x + size.x / 2, y = min.y + size.y / 2;
  const top = min.z + size.z;
  const z = (Math.max(0, top) + Math.min(0, min.z)) / 2;
  const width = .85 * size.x + .53 * size.y;
  const depth = .53 * size.x + .85 * size.y;
  const scale = Math.min((w - 100) / width, (h - 44) / (.42 * depth + .91 * Math.max(size.z, Math.abs(top), Math.abs(min.z))));
  const project = v => {
    const dx = v.x - x, dy = v.y - y, dz = v.z - z;
    const d = .53 * dx - .85 * dy;
    return [w/2 + (.85 * dx + .53 * dy) * scale, h/2 + (.42*d - .91*dz) * scale, .91*d + .42*dz];
  };
  function path(points, fill, line) {
    ctx.beginPath();
    for (const p of points) ctx.lineTo(p[0],p[1]);
    if (fill) { ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); }
    ctx.strokeStyle = line;
    ctx.stroke();
  }
  ctx.setTransform(2,0,0,2,0,0);
  ctx.clearRect(0,0,w,h);
  ctx.lineWidth = .75;
  const step = 10 ** Math.floor(Math.log10(Math.max(size.x,size.y) / 3));
  const a = size.x / 2 + 12/scale, b = size.y / 2 + 12/scale;
  const grid = (i,j) => project({x:x+i,y:y+j,z:0});
  path([grid(-a,-b),grid(a,-b),grid(a,b),grid(-a,b)], '#222931','#536475');
  for (let i = 0; i <= a && i*scale < w; i += Math.max(step, 8/scale)) {
    for (const k of [i,-i]) path([grid(k,-b),grid(k,b)],null,'#343f4b');
  }
  for (let i = 0; i <= b && i*scale < w; i += Math.max(step, 8/scale)) {
    for (const k of [i,-i]) path([grid(-a,k),grid(a,k)],null,'#343f4b');
  }
  const detailed = surface(ctx,plan,layout,project);
  if (!detailed || min.z < 0) {
    const point = new Vector3();
    const box = [];
    for (let i=0; i<8; i++) {
      box.push(project(point.set(i&1 ? size.x : 0, i&2 ? size.y : 0, i&4 ? size.z : 0).add(min)));
      for (const bit of [1,2,4]) if (i & bit) path([box[i-bit],box[i]],null,min.z < 0 ? '#fd986b' : '#85bde8');
    }
  }
  ctx.font = '11px system-ui';
  ctx.fillStyle = '#a9bac9';
  ctx.fillText('XY   ·   Z = 0 mm', 15, h-14);
  const origin = [w-43,h-30];
  for (const [axis,dx,dy,col] of [['X',22,6,'#ef9587'],['Y',13,-12,'#9bd59c'],['Z',0,-25,'#8bbaf6']]) {
    const end = [origin[0]+dx,origin[1]+dy];
    path([origin,end],null,col);
    ctx.fillStyle = col;
    ctx.fillText(axis,end[0]+1,end[1]-2);
  }
  return detailed;
}

export async function openPrintDialog(app, format = '3mf') {
  const stl = format === 'stl';
  const vi = getLang() === 'vi';
  const selected = app.sceneManager.getSelectedObjects();
  const target = selected.length === 1 ? selected[0] : null;
  const dialog = document.createElement('dialog');
  dialog.className = 'studio-sheet';
  dialog.id = 'print-' + format;
  dialog.classList.add('print-sheet');
  dialog.setAttribute('aria-labelledby','print-title');
  dialog.innerHTML = `<header><h2 id="print-title">${vi?'Bàn in 3D':'Print bed'} · ${format.toUpperCase()}</h2>
      <span id="print-count"></span></header>
    <canvas width="1120" height="480" aria-label="${vi?'Hướng đặt trên bàn in':'Orientation preview'}"></canvas>
    <div class="print-controls">
      <label>${vi?'Phạm vi':'Export'}
        <select id="print-source"><option value="all">${vi?'Toàn cảnh đang hiện':'Visible scene'}</option></select>
      </label>
      <label>${vi?'Trục đứng của mẫu':'Model up axis'}
        <select id="print-axis">
          <option value="auto">${vi?'Tự chọn':'Automatic'}</option>
          <option value="y">Y · Studio</option>
          <option value="z">Z · CAD</option>
        </select>
      </label>
      <label>${vi?'Vị trí':'Placement'}
        <select id="print-place">
          <option value="bed">${vi?'Trên bàn · một mẫu':'On bed · one object'}</option>
          <option value="parts">${vi?'Trên bàn · từng phần':'On bed · separate'}</option>
          <option value="world">${vi?'Giữ tọa độ':'Keep coordinates'}</option>
        </select>
      </label>
      ${stl ? `<label>${vi?'Đơn vị tệp':'File units'}
        <select id="print-unit">
          <option value="mm">${vi?'mm · In 3D':'mm · 3D printing'}</option>
          <option value="m">${vi?'m · Trao đổi':'m · Exchange'}</option>
        </select>
      </label>` : ''}
      <label hidden>${vi?'Mục tiêu chia lưới CAD':'CAD chord target'}
        <select id="print-tolerance">
          <option value="0.05">0.05 mm</option>
          <option value="${PRINT_TOLERANCE_MM}" selected>${PRINT_TOLERANCE_MM} mm</option>
          <option value="0.01">0.01 mm</option>
        </select>
      </label>
    </div>
    <output role="status"></output>
    <small></small>
    <footer><button type="button">${vi?'Hủy':'Cancel'}</button>
    <button type="button" class="studio-primary" disabled>${vi?'Xuất':'Export'} ${format.toUpperCase()}</button></footer>`;
  const [source,axis,place] = dialog.querySelectorAll('select');
  const unit = dialog.querySelector('#print-unit');
  const tolerance = dialog.querySelector('#print-tolerance');
  const [cancel,save] = dialog.querySelectorAll('button');
  const canvas = dialog.querySelector('canvas');
  const status = dialog.querySelector('output'), note = dialog.querySelector('small');
  const count = dialog.querySelector('#print-count');
  if (target) {
    source.add(new Option((vi?'Đã chọn · ':'Selected · ') + (target.name || target.type), 'selected'));
    if (!stl) source.value = 'selected';
  } else source.disabled = true;
  if (stl) {
    // Existing STL exchange uses world coordinates. Changing units never
    // silently rotates or translates a part. Preview the chosen placement.
    axis.options[0].remove();
    axis.value = 'z';
    place.value = 'world';
    unit.onchange = refresh;
  }
  let plan;
  const controller = new AbortController();
  const options = () => ({ unit:unit?.value, upAxis:axis.value, placeOnBed:place.value !== 'world', separateParts:place.value === 'parts' });
  function fail(error) {
    save.disabled = true;
    status.textContent = error.message || String(error);
    status.classList.add('warning');
  }
  function refresh() {
    if (!plan) return;
    try {
      const layout = printPlacement(plan,options());
      // Ignore sub-micrometre roundoff only in the UI, never in file coordinates.
      if (Math.abs(layout.min.z) < 1e-5) layout.min.z = 0;
      const detailed = draw(canvas,plan,layout);
      count.textContent = plan.parts.length + (vi?' chi tiết':plan.parts.length === 1?' part':' parts') + (detailed?'':(vi?' · Chỉ hiện khung bao':' · Bounds only'));
      const below = layout.min.z < 0;
      status.classList.toggle('warning',below);
      status.textContent = 'XYZ   ' + layout.size.toArray().map(mm).join(' × ') + ' mm   ·   Z min ' + mm(layout.min.z) + ' mm';
      note.textContent = below ? (vi?'Có phần nằm dưới bàn. Chọn đặt cả cụm lên bàn để in.':'Part of the model is below the bed. Choose bed placement for printing.')
        : (plan.mixed && axis.value === 'auto' ? (vi?'Cảnh hỗn hợp dùng Y. ':'Mixed sources use Y up. ') : '')
          + (plan.parts.length < 2 ? '' : place.value === 'bed'
            ? (vi?'Một mẫu giữ nguyên các khối, không giữ tên riêng. ':'One object keeps the shells, without individual names. ')
            : place.value === 'parts'
              ? (vi?'Từng phần đã được tách và đặt xuống bàn. Vị trí lắp ráp thay đổi. ':'Parts spaced apart on the bed. Assembly positions change. ')
              : (vi?'Giữ tọa độ thế giới. Có thể cần đặt lại từng phần. ':'World positions preserved. Some parts may need repositioning. '))
          + (vi?'Kiểm tra hướng, bàn in và phần đỡ trong slicer.':'Check orientation, bed size and supports in your slicer.');
      if (stl) {
        note.textContent = (unit.value === 'm'
          ? (vi?'Tệp dùng mét. Slicer dùng mm sẽ đọc nhỏ hơn 1.000 lần. ':'File in metres. Millimetre slicers will read it 1,000× too small. ')
          : (vi?'STL không khai báo đơn vị chuẩn. Chọn mm trong slicer. ':'STL has no standard unit. Select mm in your slicer. '))
          + (below ? note.textContent : (vi?'Chỉ xuất lưới. Kiểm tra độ kín và lớp đầu trước khi in.':'Mesh only. Check closed surfaces and the first layer before printing.'));
        status.classList.toggle('warning',below || unit.value === 'm');
      }
      if (plan.refinements?.length) {
        const n = plan.refinements.length;
        const max = plan.refinements.reduce((v,r) => Math.max(v,r.sampleMaxMm),0).toPrecision(3);
        const triangles = plan.parts.reduce((sum,p) => sum+p.indices.length/3,0);
        count.textContent += ' · '+triangles.toLocaleString(vi?'vi':'en')+(vi?' tam giác':' triangles');
        note.textContent += vi
          ? ` Đã chia lại ${n} khối CAD cho bản in. Sai lệch lớn nhất tại các điểm kiểm tra ≈ ${max} mm. Dung sai gia công phụ thuộc máy in.`
          : ` Remeshed ${n} CAD solid${n === 1 ? '' : 's'} for printing. Peak sampled deviation ≈ ${max} mm. Manufacturing accuracy depends on the printer.`;
      }
      save.disabled = false;
    } catch (e) { fail(e); }
  }
  async function prepare() {
    plan = null;
    save.disabled = source.disabled = tolerance.disabled = true;
    count.textContent = note.textContent = '';
    canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);
    status.textContent = stl ? '' : (vi?'Đang kiểm tra khối kín…':'Checking closed solids…');
    try {
      const root = source.value === 'selected' ? target : null;
      const request = {signal:controller.signal,cadToleranceMm:Number(tolerance.value)};
      const next = await (stl ? app.exporter.prepareSTL(root,request) : app.exporter.prepare3MF(root,request));
      if (!next.parts.length) throw new Error(vi?'Không có lưới để in.':'No printable mesh.');
      if (!dialog.open) return;
      plan = next;
      tolerance.parentElement.hidden = !plan.refinements?.length;
      if (!stl) axis.options[0].textContent = (vi?'Tự chọn · ':'Auto · ') + (plan.stepOnly?'Z (STEP)':'Y (Studio)');
      refresh();
    } catch (e) { fail(e); }
    finally { source.disabled = !target; tolerance.disabled = false; }
  }
  source.onchange = prepare;
  tolerance.onchange = prepare;
  axis.onchange = place.onchange = refresh;
  cancel.onclick = () => dialog.close();
  save.onclick = () => {
    if (!plan || save.disabled) return;
    try {
      if (stl) app.exporter.finishSTL(plan,options());
      else app.exporter.finish3MF(plan,options());
      dialog.close();
    } catch (e) { fail(e); }
  };
  document.body.append(dialog);
  try {
    dialog.showModal();
    const closed = new Promise(resolve => { dialog.onclose = () => resolve(); });
    void prepare();
    await closed;
  } finally {
    controller.abort();
    dialog.remove();
  }
}
