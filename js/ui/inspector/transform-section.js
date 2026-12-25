/**
 * Inspector Identity, Transform Scrubbing & Undoable Transaction Engine.
 * Extracted from js/ui/inspector.js (Track 5.3 Wave 2).
 */
import * as THREE from 'three';
import { escapeHtml } from '../../core/escape-html.js';
import { TransformCommand } from '../../core/scene-manager.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function renderIdentitySection(insp) {
  const ident = document.createElement('div');
  ident.className = 'prop-object-identity';

  ident.innerHTML = `
    <svg class="prop-object-icon" viewBox="0 0 16 16">
      <path d="M8 1l7 4v6l-7 4-7-4V5l7-4z"/>
    </svg>
    <input type="text" class="prop-object-name-input" value="${escapeHtml(insp.targetObject.name || 'Object')}" title="Object Name" spellcheck="false" />
  `;

  const nameInput = ident.querySelector('.prop-object-name-input');
  nameInput.addEventListener('change', (e) => {
    const newName = e.target.value.trim() || 'Object';
    if (insp.sceneManager?.renameObject) {
      insp.sceneManager.renameObject(insp.targetObject, newName);
    } else {
      insp.targetObject.name = newName;
    }
    window.dispatchEvent(new CustomEvent('blender:objectRenamed', {
      detail: { uuid: insp.targetObject.uuid, name: newName }
    }));
  });

  insp.contentBody.appendChild(ident);
}

export function createScrubGroupHTML(property, axis, value, unit) {
  const num = Number(value).toFixed(2);
  return `
    <div class="scrub-input-wrap" data-prop="${property}" data-axis="${axis.toLowerCase()}" data-unit="${unit}">
      <span class="scrub-badge axis-${axis.toLowerCase()}">${axis}</span>
      <input type="text" class="scrub-input" aria-label="${escapeHtml(property)} ${escapeHtml(axis)}" value="${num}${unit}" autocomplete="off" spellcheck="false" />
    </div>
  `;
}

export function getDimensions(obj) {
  if (!obj) return { x: 0, y: 0, z: 0 };
  try {
    const box = new THREE.Box3().setFromObject(obj);
    const size = new THREE.Vector3();
    box.getSize(size);
    return { x: size.x, y: size.y, z: size.z };
  } catch (e) {
    return { x: 0, y: 0, z: 0 };
  }
}

export function evaluateNumericExpression(expr, fallback = 0) {
  if (typeof expr === 'number') return expr;
  if (!expr || typeof expr !== 'string') return fallback;
  const cleaned = expr.trim().replace(/°|m|px|x/gi, '');
  if (!cleaned) return fallback;
  const directNum = parseFloat(cleaned);
  if (!isNaN(directNum) && !/[+\-*/^()]/.test(cleaned)) {
    return directNum;
  }
  try {
    const sanitized = cleaned
      .replace(/\bpi\b/gi, String(Math.PI))
      .replace(/\be\b/gi, String(Math.E));
    if (/^[\d\s+\-*/().%]+$/.test(sanitized)) {
      const result = Function('"use strict"; return (' + sanitized + ')')();
      return isFinite(result) ? result : fallback;
    }
  } catch (e) {
    console.warn('[Inspector] Invalid numeric expression:', expr);
  }
  return isNaN(directNum) ? fallback : directNum;
}

export function renderTransformSection(insp) {
  const card = insp.createCard('Transform', true);

  const pos = insp.targetObject.position || { x: 0, y: 0, z: 0 };
  const rot = insp.targetObject.rotation ? {
    x: insp.targetObject.rotation.x * RAD2DEG,
    y: insp.targetObject.rotation.y * RAD2DEG,
    z: insp.targetObject.rotation.z * RAD2DEG
  } : { x: 0, y: 0, z: 0 };
  const scale = insp.targetObject.scale || { x: 1, y: 1, z: 1 };
  const dim = getDimensions(insp.targetObject);

  card.body.innerHTML = `
    <div class="prop-row">
      <span class="prop-label">Location</span>
      <div class="prop-field-group">
        ${createScrubGroupHTML('pos', 'X', pos.x, 'm')}
        ${createScrubGroupHTML('pos', 'Y', pos.y, 'm')}
        ${createScrubGroupHTML('pos', 'Z', pos.z, 'm')}
      </div>
      ${insp._createPinButtonHtml('transform.location', 'Location')}
    </div>

    <div class="prop-row">
      <span class="prop-label">Rotation</span>
      <div class="prop-field-group">
        ${createScrubGroupHTML('rot', 'X', rot.x, '°')}
        ${createScrubGroupHTML('rot', 'Y', rot.y, '°')}
        ${createScrubGroupHTML('rot', 'Z', rot.z, '°')}
      </div>
      ${insp._createPinButtonHtml('transform.rotation', 'Rotation')}
    </div>

    <div class="prop-row">
      <span class="prop-label">Scale</span>
      <div class="prop-field-group">
        ${createScrubGroupHTML('scale', 'X', scale.x, '')}
        ${createScrubGroupHTML('scale', 'Y', scale.y, '')}
        ${createScrubGroupHTML('scale', 'Z', scale.z, '')}
      </div>
      ${insp._createPinButtonHtml('transform.scale', 'Scale')}
    </div>

    <div class="prop-row">
      <span class="prop-label">Dimensions</span>
      <div class="prop-field-group">
        ${createScrubGroupHTML('dim', 'X', dim.x, 'm')}
        ${createScrubGroupHTML('dim', 'Y', dim.y, 'm')}
        ${createScrubGroupHTML('dim', 'Z', dim.z, 'm')}
      </div>
    </div>
  `;

  setupScrubHandlers(insp, card.body);
  insp._bindPinToggleButtons(card.body);
  insp.contentBody.appendChild(card.card);
}

export function setupScrubHandlers(insp, containerEl) {
  const scrubWraps = Array.from(containerEl.querySelectorAll('.scrub-input-wrap'));

  scrubWraps.forEach((wrap, index) => {
    const prop = wrap.dataset.prop;
    const axis = wrap.dataset.axis;
    const unit = wrap.dataset.unit || '';
    const input = wrap.querySelector('.scrub-input');
    const badge = wrap.querySelector('.scrub-badge');

    let startX = 0;
    let startVal = 0;
    let isDragging = false;
    let hasMoved = false;
    let preTransformSnapshot = null;

    const takeSnapshot = () => {
      if (!insp.targetObject) return null;
      return {
        position: insp.targetObject.position.clone(),
        quaternion: insp.targetObject.quaternion.clone(),
        scale: insp.targetObject.scale.clone()
      };
    };

    const commitUndo = (pre) => {
      if (!pre || !insp.targetObject || !insp.sceneManager) return;
      const post = {
        position: insp.targetObject.position.clone(),
        quaternion: insp.targetObject.quaternion.clone(),
        scale: insp.targetObject.scale.clone()
      };
      if (!pre.position.equals(post.position) ||
          !pre.quaternion.equals(post.quaternion) ||
          !pre.scale.equals(post.scale)) {
        const cmd = new TransformCommand(insp.targetObject, pre, post, () => {
          insp.updateTransformFields();
        });
        insp.sceneManager.executeCommand(cmd);
      }
    };

    const startScrub = (e) => {
      if (e.button !== 0) return;
      if (e.target === input && document.activeElement === input) return;
      e.preventDefault();
      e.stopPropagation();

      startX = e.clientX;
      startVal = insp.getCurrentPropValue(prop, axis);
      isDragging = true;
      hasMoved = false;
      preTransformSnapshot = takeSnapshot();
      insp.isEditingInput = true;
      document.body.style.cursor = 'ew-resize';

      const onMouseMove = (ev) => {
        if (!isDragging) return;
        const deltaX = ev.clientX - startX;
        if (!hasMoved && Math.abs(deltaX) <= 3) return;
        hasMoved = true;

        let step = (prop === 'scale' || prop === 'dim') ? 0.005 : 0.01;
        if (ev.shiftKey) step *= 0.1;
        if (ev.ctrlKey) step *= 10.0;

        let newVal = startVal + deltaX * step;
        if (prop === 'rot') {
          step = ev.shiftKey ? 0.05 : (ev.ctrlKey ? 5.0 : 0.5);
          newVal = startVal + deltaX * step;
        }
        if (prop === 'scale' || prop === 'dim') {
          newVal = Math.max(0.0001, newVal);
        }

        insp.applyPropValue(prop, axis, newVal);
        input.value = `${newVal.toFixed(2)}${unit}`;
        insp.updateRelatedFields(prop);
        insp._emitObjectTransformed('interactive');
      };

      const onMouseUp = () => {
        isDragging = false;
        insp.isEditingInput = false;
        document.body.style.cursor = '';
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);

        if (hasMoved) {
          insp.notifyTransformChange();
          commitUndo(preTransformSnapshot);
        } else {
          input.focus();
          input.select();
        }
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    };

    wrap.title = `Drag horizontally anywhere on ${axis.toUpperCase()} pill to scrub, or click to type`;
    wrap.addEventListener('mousedown', startScrub);

    wrap.addEventListener('click', (e) => {
      if (e.target !== badge && document.activeElement !== input) {
        input.focus();
        input.select();
      }
    });

    input.addEventListener('focus', () => {
      insp.isEditingInput = true;
      preTransformSnapshot = takeSnapshot();
      const rawNum = insp.getCurrentPropValue(prop, axis);
      input.value = Number.isInteger(rawNum) ? rawNum.toString() : rawNum.toFixed(3);
      setTimeout(() => input.select(), 0);
    });

    input.addEventListener('click', () => {
      input.select();
    });

    input.addEventListener('input', () => {
      if (!insp.targetObject) return;
      const parsed = evaluateNumericExpression(input.value, null);
      if (parsed !== null && !isNaN(parsed) && isFinite(parsed)) {
        insp.applyPropValue(prop, axis, parsed);
        insp.updateRelatedFields(prop);
        insp.notifyTransformChange();
      }
    });

    const commitInput = () => {
      insp.isEditingInput = false;
      const currentVal = insp.getCurrentPropValue(prop, axis);
      const parsed = evaluateNumericExpression(input.value, currentVal);

      insp.applyPropValue(prop, axis, parsed);
      input.value = `${parsed.toFixed(2)}${unit}`;
      insp.updateRelatedFields(prop);
      insp.notifyTransformChange();
      commitUndo(preTransformSnapshot);
    };

    input.addEventListener('blur', () => {
      if (insp.isEditingInput) {
        commitInput();
      }
    });

    input.addEventListener('keydown', (e) => {
      e.stopPropagation();

      if (e.key === 'Enter') {
        e.preventDefault();
        commitInput();
        input.blur();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        commitInput();
        const nextIndex = e.shiftKey
          ? (index - 1 + scrubWraps.length) % scrubWraps.length
          : (index + 1) % scrubWraps.length;
        const nextInput = scrubWraps[nextIndex]?.querySelector('.scrub-input');
        if (nextInput) {
          setTimeout(() => {
            nextInput.focus();
            nextInput.select();
          }, 10);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        insp.isEditingInput = false;
        input.value = `${insp.getCurrentPropValue(prop, axis).toFixed(2)}${unit}`;
        input.blur();
      }
    });
  });
}

export function updateRelatedFields(insp, changedProp) {
  if (!insp.contentBody || !insp.targetObject) return;
  const wraps = insp.contentBody.querySelectorAll('.scrub-input-wrap');
  wraps.forEach((wrap) => {
    const p = wrap.dataset.prop;
    const a = wrap.dataset.axis;
    const u = wrap.dataset.unit || '';
    const inp = wrap.querySelector('.scrub-input');
    if (p !== changedProp && inp && document.activeElement !== inp) {
      const v = insp.getCurrentPropValue(p, a);
      inp.value = `${v.toFixed(2)}${u}`;
    }
  });
}

export function getCurrentPropValue(insp, prop, axis) {
  if (!insp.targetObject) return 0;
  if (prop === 'pos') {
    return insp.targetObject.position ? insp.targetObject.position[axis] : 0;
  } else if (prop === 'rot') {
    return insp.targetObject.rotation ? insp.targetObject.rotation[axis] * RAD2DEG : 0;
  } else if (prop === 'scale') {
    return insp.targetObject.scale ? insp.targetObject.scale[axis] : 1;
  } else if (prop === 'dim') {
    return getDimensions(insp.targetObject)[axis] || 0;
  }
  return 0;
}

export function applyPropValue(insp, prop, axis, val) {
  if (!insp.targetObject) return;
  const channel = prop === 'pos' ? insp.targetObject.position
    : prop === 'rot' ? insp.targetObject.rotation : insp.targetObject.scale;
  const previous = channel?.[axis];
  if (prop === 'pos' && insp.targetObject.position) {
    insp.targetObject.position[axis] = val;
  } else if (prop === 'rot' && insp.targetObject.rotation) {
    insp.targetObject.rotation[axis] = val * DEG2RAD;
  } else if (prop === 'scale' && insp.targetObject.scale) {
    insp.targetObject.scale[axis] = Math.max(0.0001, val);
  } else if (prop === 'dim') {
    const currentDim = getDimensions(insp.targetObject);
    if (currentDim[axis] > 0.0001 && val > 0) {
      const ratio = val / currentDim[axis];
      insp.targetObject.scale[axis] *= ratio;
    }
  }

  if (channel?.[axis] !== previous) insp.sceneManager?.markEdited?.();
  if (insp.targetObject.updateMatrixWorld) {
    insp.targetObject.updateMatrixWorld(true);
  }

  if (insp.sceneManager?.requestRender) {
    insp.sceneManager.requestRender();
  }
}

export function emitObjectTransformed(insp, phase = 'interactive', force = false) {
  if (!insp.targetObject || typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (!force && phase === 'interactive' && now - (insp._lastTransformEventTime || 0) < 50) return;
  insp._lastTransformEventTime = now;
  window.dispatchEvent(new CustomEvent('blender:objectTransformed', {
    detail: { object: insp.targetObject, source: 'inspector', phase }
  }));
}

export function notifyTransformChange(insp) {
  if (insp.sceneManager?.onTransformChanged) {
    insp.sceneManager.onTransformChanged(insp.targetObject);
  }
  window.dispatchEvent(new CustomEvent('blender:transformUpdated', { detail: insp.targetObject }));
  emitObjectTransformed(insp, 'interactive', false);
}

export function updateTransformFields(insp) {
  if (!insp.contentBody || !insp.targetObject) return;

  const wraps = insp.contentBody.querySelectorAll('.scrub-input-wrap');
  wraps.forEach((wrap) => {
    const prop = wrap.dataset.prop;
    const axis = wrap.dataset.axis;
    const unit = wrap.dataset.unit || '';
    const input = wrap.querySelector('.scrub-input');
    if (document.activeElement === input) return;
    const val = insp.getCurrentPropValue(prop, axis);
    input.value = `${val.toFixed(2)}${unit}`;
  });
}

export function bindInspectorTransaction(insp, element, label, capture, apply, restore, options = {}) {
  if (!element) return;
  const eventName = options.event || 'input';
  const finalizeEvents = options.finalizeEvents || ['change', 'pointerup', 'blur'];
  let active = null;
  const finish = () => {
    if (!active) return;
    active.after = capture();
    active = null;
    insp.isEditingInput = false;
  };
  const run = (event) => {
    if (!active) {
      const before = capture();
      insp.isEditingInput = true;
      apply(event);
      const after = capture();
      if ((options.isEqual ? options.isEqual(before, after) : JSON.stringify(before) === JSON.stringify(after))) {
        insp.isEditingInput = false;
        return;
      }
      const transaction = { before, after, command: null };
      transaction.command = {
        description: `Inspector: ${label}`,
        bytes: 0,
        execute: () => restore(transaction.after),
        undo: () => restore(transaction.before),
      };
      active = transaction;
      insp.sceneManager?.recordExecutedCommand?.(transaction.command);
    } else {
      apply(event);
      active.after = capture();
    }
  };
  element.addEventListener(eventName, run);
  if (eventName === 'change') {
    element.addEventListener('change', finish);
  } else {
    for (const finalizeEvent of finalizeEvents) element.addEventListener(finalizeEvent, finish);
  }
}
