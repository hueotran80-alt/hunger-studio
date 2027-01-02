import { getLang } from '../core/i18n.js';

// Review the addressable takes and the actual material mapping before
// encoding any images. Keep direct, non-interactive exporters usable.
export async function offerFbxExport(exporter) {
  const vi = getLang() === 'vi';
  const {names, animations, warnings} = exporter.inspectFBX({vi});
  if (!warnings.length && !names.length) return exporter.exportFBX();

  const sheet = document.createElement('dialog');
  sheet.id = 'fbx-review';
  sheet.className = 'studio-sheet';
  sheet.setAttribute('aria-labelledby','fbx-title');
  sheet.innerHTML = `<header><h2 id="fbx-title">${vi?'Xuất FBX':'Export FBX'}</h2></header>
    <section>
      <label>${vi?'Chuyển động':'Animation'}<select id="fbx-takes"></select></label>
      <ul></ul>
      <p>${vi?'Chọn GLB để giữ các bộ UV và vật liệu PBR. GLB bao gồm toàn bộ clip.':
        'Choose GLB for multiple UV sets and PBR materials. GLB includes all clips.'}</p>
    </section>
    <footer>
      <button type="button" value="cancel">${vi?'Hủy':'Cancel'}</button>
      <button type="button" value="glb">${vi?'Xuất GLB':'Export GLB'}</button>
      <button type="button" value="fbx" class="studio-primary">${vi?'Xuất FBX':'Export FBX'}</button>
    </footer>`;
  const menu = sheet.querySelector('select');
  menu.parentElement.hidden = !names.length;
  menu.add(new Option((vi?'Tất cả clip':'All clips')+' ('+names.length+')','all'));
  names.forEach((name,i)=>menu.add(new Option((vi?'Chỉ xuất ':'Only ')+name,String(i))));
  const list = sheet.querySelector('ul');
  list.hidden = !warnings.length;
  for (const message of warnings) {
    const li = document.createElement('li');
    li.textContent = message;
    list.appendChild(li);
  }
  for (const button of sheet.querySelectorAll('button')) button.onclick = () => sheet.close(button.value);
  document.body.appendChild(sheet);
  try {
    sheet.showModal();
    await new Promise(resolve=>{sheet.onclose=resolve});
    if (sheet.returnValue === 'glb') return await exporter.exportGLTF(null,{binary:true,compression:'none',textureFormat:'source'});
    if (sheet.returnValue !== 'fbx') return;
    const options = menu.value === 'all' ? {animations} : {clip:animations[menu.value],clipName:names[menu.value]};
    return exporter.exportFBX(null,options);
  } finally {
    sheet.remove();
  }
}
