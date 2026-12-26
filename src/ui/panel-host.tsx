import { useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { createStore, useStore } from 'zustand';

// Keep the editor controllers and their live inputs intact across opens.
// The browser owns modality. Radix owns Tab traversal only for the top panel.
const layers = createStore<{ stack: HTMLElement[] }>(() => ({ stack: [] }));

type Props = { panel: HTMLElement; cancel: () => void };
function PanelHost({ panel, cancel }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const active = useStore(layers, state => state.stack.at(-1) === panel);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const content = panel.matches('[role=dialog]') ? panel : panel.querySelector('[role=dialog]');
    for (const attr of ['aria-label', 'aria-labelledby']) {
      const label = content?.getAttribute(attr);
      if (label) dialog.setAttribute(attr, label);
    }
    dialog.append(panel);
    panel.hidden = false;
    dialog.showModal();
    layers.setState(s => ({ stack: [...s.stack, panel] }));
    return () => {
      layers.setState(s => ({ stack: s.stack.filter(p => p !== panel) }));
      panel.hidden = true;
      dialog.close();
      document.body.append(panel);
    };
  }, [panel]);

  return createPortal(
    <FocusScope asChild loop={active} onMountAutoFocus={e=>e.preventDefault()} onUnmountAutoFocus={e=>e.preventDefault()}>
      <dialog className="studio-host" ref={ref}
        onCancel={e=>{ e.preventDefault(); cancel(); }}
        onKeyDown={e=>{
          if (e.key === 'Escape' && !e.nativeEvent.isComposing && !e.defaultPrevented) {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          }
        }} />
    </FocusScope>, document.body
  );
}

export function mountPanel(panel: HTMLElement, cancel: () => void) {
  const root = createRoot(document.createDocumentFragment());
  flushSync(() => root.render(<PanelHost panel={panel} cancel={cancel}/>));
  return () => root.unmount();
}

// A real method=dialog form preserves browser cancellation, the default
// non-destructive action and the existing ProjectSession revision check.
export function mountDiscard(vi: boolean) {
  const root = createRoot(document.createDocumentFragment());
  const ref = {current:null as HTMLDialogElement | null};
  flushSync(() => root.render(createPortal(
    <FocusScope asChild loop onMountAutoFocus={e=>e.preventDefault()} onUnmountAutoFocus={e=>e.preventDefault()}>
      <dialog ref={ref} id="project-discard" aria-labelledby="discard-title">
        <form method="dialog">
          <strong id="discard-title">{vi ? 'Thay thế dự án hiện tại?' : 'Replace current project?'}</strong>
          <p>{vi ? 'Các thay đổi chưa lưu sẽ bị mất.' : 'Unsaved changes will be lost.'}</p>
          <button value="cancel">{vi ? 'Hủy' : 'Cancel'}</button>
          <button value="replace">{vi ? 'Thay thế' : 'Replace'}</button>
        </form>
      </dialog>
    </FocusScope>, document.body
  )));
  return {dialog: ref.current!, dispose: () => root.unmount()};
}
