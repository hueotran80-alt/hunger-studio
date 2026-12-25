/**
 * Progressive React 2C Island for Inspector Mesh/Object Data Diagnostics.
 * Strictly isolated inside `.inspector-react-root`; never shares DOM subtrees
 * with Vanilla sections and never duplicates SceneManager state or history.
 */
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as Tabs from '@radix-ui/react-tabs';
import { createStore, useStore } from 'zustand';

export interface MaterialSlotSummary {
  index: number;
  name: string;
  type: string;
  transparent: boolean;
}

export interface DataSnapshot {
  name: string;
  type: string;
  uuid: string;
  vertices: number;
  triangles: number;
  indexed: boolean;
  attributes: string[];
  uvChannels: string[];
  geometryKB: number;
  castShadow: boolean;
  receiveShadow: boolean;
  materials: MaterialSlotSummary[];
}

export interface InspectorDataIslandProps {
  getSnapshot: () => DataSnapshot;
  t: (key: string, fallback: string) => string;
  onRecalcNormals?: () => void;
  onFlipNormals?: () => void;
  onToggleShadow?: (field: 'castShadow' | 'receiveShadow') => void;
}

function DataDiagnosticsView({ props }: { props: InspectorDataIslandProps }) {
  const [store] = useState(() => createStore<DataSnapshot>(() => props.getSnapshot()));
  const snap = useStore(store);
  const [tab, setTab] = useState<'geometry' | 'slots' | 'flags'>('geometry');

  const refresh = () => store.setState(props.getSnapshot(), true);

  return (
    <div className="prop-card inspector-react-card" data-complexity="pro" data-react-mounted="true">
      <div className="prop-card-header" style={{ cursor: 'default' }}>
        <div className="prop-card-title">
          <span>{props.t('insp.dataInspector', 'Data Inspector')}</span>
        </div>
      </div>
      <div className="prop-card-body">
        <Tabs.Root value={tab} onValueChange={(v) => setTab(v as 'geometry' | 'slots' | 'flags')}>
          <Tabs.List className="insp-react-tabs" aria-label={props.t('insp.dataInspectorTabs', 'Data Inspector Tabs')}>
            <Tabs.Trigger value="geometry" className="insp-react-tab" onClick={() => setTab('geometry')}>
              {props.t('insp.tabGeometry', 'Attributes')}
            </Tabs.Trigger>
            <Tabs.Trigger value="slots" className="insp-react-tab" onClick={() => setTab('slots')}>
              {props.t('insp.tabSlots', 'Slots')} ({snap.materials.length})
            </Tabs.Trigger>
            <Tabs.Trigger value="flags" className="insp-react-tab" onClick={() => setTab('flags')}>
              {props.t('insp.tabFlags', 'Shadows')}
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="geometry" className="insp-react-pane">
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.geomType', 'Type')}</span>
              <span className="prop-value">{snap.type} · {snap.indexed ? 'Indexed' : 'Non-Indexed'}</span>
            </div>
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.geomBuffer', 'Buffers')}</span>
              <span className="prop-value">{snap.geometryKB.toFixed(1)} KB</span>
            </div>
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.geomUvs', 'UV Maps')}</span>
              <span className="prop-value">{snap.uvChannels.length > 0 ? snap.uvChannels.join(', ') : 'None'}</span>
            </div>
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.geomAttrs', 'Attrs')}</span>
              <span className="prop-value" style={{ fontSize: 10 }}>{snap.attributes.join(', ') || '—'}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
              <button
                type="button"
                className="blender-btn insp-react-btn"
                onClick={() => { props.onRecalcNormals?.(); refresh(); }}
              >
                {props.t('insp.recalcNormals', 'Recalc Normals')}
              </button>
              <button
                type="button"
                className="blender-btn insp-react-btn"
                onClick={() => { props.onFlipNormals?.(); refresh(); }}
              >
                {props.t('insp.flipNormals', 'Flip Normals')}
              </button>
            </div>
          </Tabs.Content>

          <Tabs.Content value="slots" className="insp-react-pane">
            {snap.materials.length === 0 ? (
              <div className="prop-value" style={{ fontSize: 11 }}>{props.t('insp.noMaterialSlots', 'No material slots')}</div>
            ) : (
              snap.materials.map((slot) => (
                <div className="prop-row" key={slot.index}>
                  <span className="prop-label">#{slot.index}</span>
                  <span className="prop-value">
                    {slot.name} · {slot.type.replace(/^Mesh|Material$/g, '')}
                    {slot.transparent ? ' (Alpha)' : ''}
                  </span>
                </div>
              ))
            )}
          </Tabs.Content>

          <Tabs.Content value="flags" className="insp-react-pane">
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.castShadow', 'Cast Shadow')}</span>
              <button
                type="button"
                className="blender-btn insp-react-btn"
                aria-pressed={snap.castShadow}
                onClick={() => { props.onToggleShadow?.('castShadow'); refresh(); }}
              >
                {snap.castShadow ? props.t('common.on', 'On') : props.t('common.off', 'Off')}
              </button>
            </div>
            <div className="prop-row">
              <span className="prop-label">{props.t('insp.receiveShadow', 'Receive Shadow')}</span>
              <button
                type="button"
                className="blender-btn insp-react-btn"
                aria-pressed={snap.receiveShadow}
                onClick={() => { props.onToggleShadow?.('receiveShadow'); refresh(); }}
              >
                {snap.receiveShadow ? props.t('common.on', 'On') : props.t('common.off', 'Off')}
              </button>
            </div>
          </Tabs.Content>
        </Tabs.Root>
      </div>
    </div>
  );
}

export function mountInspectorDataIsland(host: HTMLElement, props: InspectorDataIslandProps): () => void {
  const root = createRoot(host);
  let unmounted = false;
  flushSync(() => root.render(<DataDiagnosticsView props={props} />));
  return () => {
    if (unmounted) return;
    unmounted = true;
    root.unmount();
  };
}
