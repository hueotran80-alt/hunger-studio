// Existing panels keep their native listeners and identifiers while sharing
// the same tab boundary as the new dialogs.
export function keepTabInside(panel) {
  panel.addEventListener('keydown', e => {
    if (e.key !== 'Tab' || e.defaultPrevented) return;
    const items = [...panel.querySelectorAll('button,input,select,textarea,a[href],[tabindex]')]
      .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = items[0], last = items.at(-1);
    if (!first || !items.includes(e.target) || e.target === (e.shiftKey ? first : last)) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }
  });
}

export function bindMenuKeys(item, button, toggle) {
  const dropdown = item.querySelector('.menu-dropdown');
  if (!dropdown) return;
  button.setAttribute('aria-haspopup','menu');
  const sync = () => button.setAttribute('aria-expanded',String(item.classList.contains('open')));
  sync();
  new MutationObserver(sync).observe(item,{attributes:true,attributeFilter:['class']});
  for (const group of item.querySelectorAll('.menu-dropdown,.submenu-flyout')) group.setAttribute('role','menu');
  for (const entry of item.querySelectorAll('.dropdown-item')) {
    entry.tabIndex = -1;
    entry.setAttribute('role','menuitem');
    if(entry.nextElementSibling?.matches('.submenu-flyout')) entry.setAttribute('aria-haspopup','menu');
  }
  function entries(group) {
    return [...group.querySelectorAll('.dropdown-item')].filter(el =>
      el.closest('[role=menu]') === group && el.getClientRects().length && !el.matches('.disabled,[aria-disabled=true]'));
  }
  item.addEventListener('keydown', e => {
    const entry = e.target.closest('.dropdown-item');
    const group = entry?.closest('[role=menu]') || dropdown;
    const child = entry?.nextElementSibling;
    if(e.key==='Tab'){item.classList.remove('open');return}
    if(e.key==='ArrowDown' || e.key==='ArrowUp' || e.key==='Home' || e.key==='End'){
      if(!item.classList.contains('open'))toggle();
      const list=entries(group), i=list.indexOf(entry);
      const next=e.key==='Home'?0:e.key==='End'?list.length-1:
        e.key==='ArrowDown'?i+1:(i<0?list.length:i)-1;
      list[(next+list.length)%list.length]?.focus();
    } else if(e.key==='Escape' || (e.key==='ArrowLeft' && group!==dropdown)){
      if(group!==dropdown)group.previousElementSibling?.focus();
      else {item.classList.remove('open');button.focus()}
    } else if(entry && ['ArrowRight','Enter',' '].includes(e.key) && child?.matches('.submenu-flyout')){
      entries(child)[0]?.focus();
    } else if(entry && ['Enter',' '].includes(e.key)){
      if(!e.repeat)entry.click();
    } else return;
    e.preventDefault();e.stopPropagation();
  });
  item.addEventListener('focusout',e=>{
    if(e.relatedTarget && !item.contains(e.relatedTarget))item.classList.remove('open');
  });
}
