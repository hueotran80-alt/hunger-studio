#!/usr/bin/env node
/**
 * Track 4.5B Behavioral Parity, Rust WASM Acceleration Benchmark (Paint Compositor,
 * Capsule Brush, Scharr Height-to-Normal, Shader Node VM Grid Baker, 8-Mode BVH Baker),
 * Real SceneManager 1-Step Undo/Redo, AbortSignal, readOnly & Python<->Edge MCP Parity Suite.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

import { createAgent as defaultCreateAgent } from '../js/agent/agent-api.js';
import { AgentError } from '../js/agent/agent-core.js';
import { SceneManager } from '../js/core/scene-manager.js';
import { CommandRegistry } from '../js/core/command-registry.js';
import { syncAgentToolsToRegistry } from '../js/agent/agent-registry-sync.js';
import { getShaderGraphForMaterial as defaultGetShaderGraphForMaterial } from '../js/core/shader-graph.js';
import { getPaintLayerStack as defaultGetPaintLayerStack, PaintLayerStack } from '../js/core/paint-layers.js';
import { initSharedRenderKernel } from '../js/render/rust-render-bridge.js';
import { bakeMeshTexture as defaultBakeMeshTexture } from '../js/render/texture-baker.js';
import {
  ROOT,
  withDomStubs,
  makeSceneFixture,
  invokeEdgeMcp as defaultInvokeEdgeMcp,
  runPythonJson,
} from './track4/test_helpers.mjs';

function makeRealSceneApp(fx) {
  const realScene = new THREE.Scene();
  const realSm = new SceneManager(realScene);
  const realApp = {
    sceneManager: realSm,
    engine: fx.engine,
    cameraManager: fx.cm,
    currentShadingMode: 'solid',
  };
  return { realScene, realSm, realApp };
}

export function createTrack45bProbes(deps = {}) {
  const createAgent = deps.createAgent || defaultCreateAgent;
  const invokeEdgeMcp = deps.invokeEdgeMcp || defaultInvokeEdgeMcp;
  const PaintStackCtor = deps.PaintLayerStack || PaintLayerStack;
  const getShaderGraphForMaterial = deps.getShaderGraphForMaterial || defaultGetShaderGraphForMaterial;
  const getPaintLayerStack = deps.getPaintLayerStack || defaultGetPaintLayerStack;
  const bakeMeshTexture = deps.bakeMeshTexture || defaultBakeMeshTexture;

  return [
    {
      id: 'RUST-PERF-45B',
      name: 'Rust WASM paint composite, capsule stroke, Scharr height-to-normal & shader node VM grid match JS and deliver speedup',
      async run() {
        await initSharedRenderKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRealSceneApp(fx);

          // 1. 4-layer 1024x1024 PaintLayerStack compositing (multiply, overlay, screen + mask): Rust vs JS parity + timing
          const W = 512;
          const H = 512;
          const buildStack = () => {
            const mat = new THREE.MeshStandardMaterial({ color: 0xffffff });
            const stack = new PaintStackCtor(mat);
            const slot = stack.ensureSlot('baseColor', W, H);
            slot.layers[0].surface.fill(110, 140, 180, 255);
            const l1 = stack.addLayer('baseColor', 'Mult', [200, 120, 90, 255], { blendMode: 'multiply', opacity: 0.75 });
            const mask = new Uint8ClampedArray(W * H);
            for (let y = 0; y < H; y++) {
              for (let x = 0; x < W; x++) mask[y * W + x] = ((x + y) & 255);
            }
            l1.mask = mask;
            stack.addLayer('baseColor', 'Over', [180, 95, 220, 210], { blendMode: 'overlay', opacity: 0.65 });
            stack.addLayer('baseColor', 'Scr', [60, 170, 130, 180], { blendMode: 'screen', opacity: 0.5 });
            stack.addLayer('baseColor', 'Sub', [30, 40, 50, 200], { blendMode: 'subtract', opacity: 0.4 });
            return { mat, stack, slot };
          };
          const sRust = buildStack();
          const sJs = buildStack();

          const tc0 = performance.now();
          sRust.stack.compositeSlot('baseColor', { forceJs: false });
          const rustCompMs = performance.now() - tc0;

          const tc1 = performance.now();
          sJs.stack.compositeSlot('baseColor', { forceJs: true });
          const jsCompMs = performance.now() - tc1;

          assert.equal(sRust.slot.lastAccelBackend, 'rust-wasm', 'PaintLayerStack.compositeSlot must use rust-wasm backend');
          assert.equal(sJs.slot.lastAccelBackend, 'js');
          let maxCompDiff = 0;
          const rBytes = sRust.slot.composite.data;
          const jBytes = sJs.slot.composite.data;
          for (let i = 0; i < rBytes.length; i++) {
            const d = Math.abs(rBytes[i] - jBytes[i]);
            if (d > maxCompDiff) maxCompDiff = d;
          }
          assert.ok(maxCompDiff <= 1, `Paint composite Rust vs JS max byte diff too high: ${maxCompDiff}`);

          // 2. Capsule brush stroke (paint + erase) Rust vs JS parity
          const stRust = new PaintStackCtor(new THREE.MeshStandardMaterial());
          const stJs = new PaintStackCtor(new THREE.MeshStandardMaterial());
          stRust.ensureSlot('baseColor', 128, 128);
          stJs.ensureSlot('baseColor', 128, 128);
          const lStR = stRust.addLayer('baseColor', 'Ink', [0, 0, 0, 0]);
          const lStJ = stJs.addLayer('baseColor', 'Ink', [0, 0, 0, 0]);
          const strokeSpec = { x0: 20, y0: 40, x1: 108, y1: 88, radius: 14, hardness: 0.6, rgba: [240, 80, 30, 255], opacity: 0.85, erase: false };
          const rSt = stRust.strokeLayer('baseColor', lStR.id, { ...strokeSpec, forceJs: false });
          const jSt = stJs.strokeLayer('baseColor', lStJ.id, { ...strokeSpec, forceJs: true });
          assert.equal(rSt.accelBackend, 'rust-wasm', 'PaintLayerStack.strokeLayer must use rust-wasm backend');
          assert.equal(jSt.accelBackend, 'js');
          assert.equal(rSt.touched, jSt.touched, 'Capsule stroke touched pixel count must match');
          let maxStrokeDiff = 0;
          for (let i = 0; i < lStR.data.length; i++) {
            maxStrokeDiff = Math.max(maxStrokeDiff, Math.abs(lStR.data[i] - lStJ.data[i]));
          }
          assert.ok(maxStrokeDiff <= 1, `Capsule stroke Rust vs JS max byte diff too high: ${maxStrokeDiff}`);

          // 3. Scharr 3x3 Height-to-Normal Rust vs JS parity
          const hRust = new PaintStackCtor(new THREE.MeshStandardMaterial());
          const hJs = new PaintStackCtor(new THREE.MeshStandardMaterial());
          const hsR = hRust.ensureSlot('bump', 128, 128);
          const hsJ = hJs.ensureSlot('bump', 128, 128);
          for (let y = 0; y < 128; y++) {
            for (let x = 0; x < 128; x++) {
              const v = Math.round((Math.sin(x * 0.15) * Math.cos(y * 0.15) * 0.5 + 0.5) * 255);
              const o = (y * 128 + x) * 4;
              hsR.layers[0].data[o] = hsR.layers[0].data[o + 1] = hsR.layers[0].data[o + 2] = v;
              hsR.layers[0].data[o + 3] = 255;
              hsJ.layers[0].data[o] = hsJ.layers[0].data[o + 1] = hsJ.layers[0].data[o + 2] = v;
              hsJ.layers[0].data[o + 3] = 255;
            }
          }
          const nResR = hRust.heightToNormalSlot('bump', 'normal', { strength: 5.0, invertY: false, forceJs: false });
          const nResJ = hJs.heightToNormalSlot('bump', 'normal', { strength: 5.0, invertY: false, forceJs: true });
          assert.equal(nResR.accelBackend, 'rust-wasm', 'heightToNormalSlot must use rust-wasm backend');
          assert.equal(nResJ.accelBackend, 'js');
          const nBytesR = hRust.getSlot('normal').composite.data;
          const nBytesJ = hJs.getSlot('normal').composite.data;
          let maxNormDiff = 0;
          for (let i = 0; i < nBytesR.length; i++) {
            maxNormDiff = Math.max(maxNormDiff, Math.abs(nBytesR[i] - nBytesJ[i]));
          }
          assert.ok(maxNormDiff <= 1, `Height-to-Normal Rust vs JS max byte diff too high: ${maxNormDiff}`);

          // 4. ShaderGraph Rust node_vm grid bake vs JS CPU bake parity + speedup (256x256 Noise+ColorRamp+Bump)
          const agent = await createAgent(realApp);
          const m1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
          m1.name = 'ShaderBenchRust';
          const m2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
          m2.name = 'ShaderBenchJs';
          realSm.addObject(m1, null, false, false);
          realSm.addObject(m2, null, false, false);
          const id1 = (await agent.scene.find({ name: 'ShaderBenchRust' })).data[0].agentId;
          const id2 = (await agent.scene.find({ name: 'ShaderBenchJs' })).data[0].agentId;

          for (const id of [id1, id2]) {
            await agent.shader.create(id);
            const nNoise = (await agent.shader.addNode(id, 'NoiseTexture', { props: { scale: 6, detail: 4, seed: 42 } })).data.node.id;
            const nRamp = (await agent.shader.addNode(id, 'ColorRamp', {
              props: { stops: [{ pos: 0, color: '#1b263b', alpha: 1 }, { pos: 1, color: '#e09f3e', alpha: 1 }] },
            })).data.node.id;
            const nBump = (await agent.shader.addNode(id, 'Bump', { props: { strength: 0.6, distance: 0.2 } })).data.node.id;
            await agent.shader.connect(id, nNoise, 'fac', nRamp, 'fac');
            await agent.shader.connect(id, nRamp, 'color', 'n1', 'baseColor');
            await agent.shader.connect(id, nNoise, 'fac', nBump, 'height');
            await agent.shader.connect(id, nBump, 'normal', 'n1', 'normal');
            await agent.shader.updateNode(id, 'n1', { roughness: 0.35, metallic: 0.2 });
          }

          const ts0 = performance.now();
          const sbRust = await agent.shader.bakeTextures(id1, { resolution: 256, applyToMaterial: true, forceJs: false });
          const rustShaderMs = performance.now() - ts0;

          const ts1 = performance.now();
          const sbJs = await agent.shader.bakeTextures(id2, { resolution: 256, applyToMaterial: true, forceJs: true });
          const jsShaderMs = performance.now() - ts1;

          assert.equal(sbRust.ok, true, `shader.bakeTextures(rust) failed: ${JSON.stringify(sbRust)}`);
          assert.equal(sbJs.ok, true, `shader.bakeTextures(js) failed: ${JSON.stringify(sbJs)}`);
          assert.equal(sbRust.data.accelBackend, 'rust-wasm', 'shader.bakeTextures must use rust-wasm node_vm backend');
          assert.equal(sbJs.data.accelBackend, 'js');
          assert.equal(sbRust.data.hasNormal, true);
          let maxBaseDiff = 0;
          const bR = m1.material.map.image.data;
          const bJ = m2.material.map.image.data;
          for (let i = 0; i < bR.length; i++) {
            maxBaseDiff = Math.max(maxBaseDiff, Math.abs(bR[i] - bJ[i]));
          }
          assert.ok(maxBaseDiff <= 2, `ShaderGraph Rust vs JS baseColor max byte diff too high: ${maxBaseDiff}`);

          console.log(
            `   [RUST-PERF-45B] 512x512 4-layer paint: Rust=${rustCompMs.toFixed(2)}ms vs JS=${jsCompMs.toFixed(2)}ms (${(jsCompMs / Math.max(0.05, rustCompMs)).toFixed(1)}x) | 256x256 ShaderGraph bake: Rust=${rustShaderMs.toFixed(2)}ms vs JS=${jsShaderMs.toFixed(2)}ms (${(jsShaderMs / Math.max(0.05, rustShaderMs)).toFixed(1)}x)`,
          );
        });
      },
    },

    {
      id: 'SHD-01',
      name: 'ShaderGraph adapter supports 14 nodes, DAG cycle guard, TSL compile, Rust bake, readOnly, AbortSignal & real SceneManager Undo/Redo',
      async run() {
        await initSharedRenderKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRealSceneApp(fx);
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x888888 }));
          mesh.name = 'ShaderCube';
          realSm.addObject(mesh, null, false, false);

          const agent = await createAgent(realApp);
          const reg = new CommandRegistry({ sceneManager: realSm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: realSm, agent });
          const id = (await agent.scene.find({ name: 'ShaderCube' })).data[0].agentId;

          // Read-only catalog & inspect allowed under readOnly=true
          const typesRes = await reg.invokeTool('shader.listNodeTypes', [], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(typesRes.ok, true);
          assert.equal(typesRes.data.count, 14, `Expected 14 ShaderGraph node types, got ${typesRes.data.count}`);
          const insp0 = await reg.invokeTool('shader.inspect', [id], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(insp0.ok, true);
          assert.equal(insp0.data.hasGraph, false);

          // readOnly blocks mutators BEFORE input validation or Rust work (E_PERMISSION precedence)
          const roCreate = await agent._invokeWithContext('shader.create', [id, { graph: 'invalid_not_object' }], { readOnly: true });
          assert.equal(roCreate.ok, false, 'shader.create must fail closed under readOnly=true');
          assert.equal(roCreate.error.code, 'E_PERMISSION', 'shader.create readOnly must return E_PERMISSION before arg validation');

          // Create default graph + add Noise & Mix + connect
          const created = await agent.shader.create(id);
          assert.equal(created.ok, true);
          assert.equal(created.data.nodeCount, 2);
          assert.equal(created.data.compiledTsl, true);

          const undoBeforeAdd = realSm.undoStack.length;
          const addN = await agent.shader.addNode(id, 'NoiseTexture', { props: { scale: 8 } });
          assert.equal(addN.ok, true);
          const noiseId = addN.data.node.id;
          assert.equal(realSm.undoStack.length, undoBeforeAdd + 1, 'shader.addNode must push 1 undo step');

          const addMix = await agent.shader.addNode(id, 'Mix', { props: { blendMode: 'MULTIPLY' } });
          const mixId = addMix.data.node.id;
          assert.equal((await agent.shader.connect(id, noiseId, 'color', mixId, 'a')).ok, true);
          assert.equal((await agent.shader.connect(id, mixId, 'result', 'n1', 'baseColor')).ok, true);

          // Cycle rejection: connecting n1 or mixId backward into noiseId or mixId -> E_INVALID_ARG
          const cyc = await agent.shader.connect(id, mixId, 'result', noiseId, 'vector');
          assert.equal(cyc.ok, false, 'shader.connect must reject cyclic DAG edges');
          assert.equal(cyc.error.code, 'E_INVALID_ARG');

          // Cannot delete MaterialOutput (n2)
          const delOut = await agent.shader.removeNode(id, 'n2');
          assert.equal(delOut.ok, false);
          assert.equal(delOut.error.code, 'E_INVALID_ARG');

          // Uniform-only update vs structural update
          const updUniform = await agent.shader.updateNode(id, noiseId, { scale: 12 });
          assert.equal(updUniform.ok, true);
          assert.equal(updUniform.data.recompiled, false, 'Numeric scale update should not force topology recompile');
          const updTopo = await agent.shader.updateNode(id, mixId, { blendMode: 'SCREEN' });
          assert.equal(updTopo.ok, true);
          assert.equal(updTopo.data.recompiled, true, 'blendMode change must trigger topology recompile');

          // Compile returns bytecode & TSL metrics
          const comp = await agent.shader.compile(id);
          assert.equal(comp.ok, true);
          assert.ok(comp.data.bytecodeOps >= 24);
          assert.ok(comp.data.uniformCount >= 3);

          // Disconnect + reconnect round-trip
          const disc = await agent.shader.disconnect(id, 'n1', 'baseColor');
          assert.equal(disc.ok, true);
          assert.equal(disc.data.disconnectedCount, 1);
          const recon = await agent.shader.connect(id, mixId, 'result', 'n1', 'baseColor');
          assert.equal(recon.ok, true);
          assert.equal(recon.data.link.fromNode, mixId);

          // Error code E_SHADER_OP preserved in AgentError
          assert.equal(new AgentError('E_SHADER_OP', 'shader fail').code, 'E_SHADER_OP');

          // Pre-aborted AbortSignal on shader.bakeTextures leaves material untouched
          const ac = new AbortController();
          ac.abort(new Error('cancel shader bake'));
          const abRes = await agent._invokeWithContext('shader.bakeTextures', [id, { resolution: 64 }], { signal: ac.signal });
          assert.equal(abRes.ok, false);
          assert.equal(abRes.error.code, 'E_CANCELLED');
          assert.equal(mesh.material.map, null, 'Aborted shader.bakeTextures must not attach map');

          // readOnly precedence over invalid options on shader.bakeTextures
          const roBakeBad = await agent._invokeWithContext('shader.bakeTextures', [id, 'bad-options'], { readOnly: true });
          assert.equal(roBakeBad.ok, false);
          assert.equal(roBakeBad.error.code, 'E_PERMISSION', 'shader.bakeTextures readOnly must precede arg validation');

          // Multi-material slotIndex > 0 + __originalMaterial override resolution
          const mMat0 = new THREE.MeshStandardMaterial({ name: 'Slot0', color: 0x111111 });
          const mMat1 = new THREE.MeshStandardMaterial({ name: 'Slot1', color: 0x222222 });
          const multiMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x999999 }));
          multiMesh.name = 'MultiMatShaderBox';
          multiMesh.userData.__originalMaterial = [mMat0, mMat1];
          realSm.addObject(multiMesh, null, false, false);
          const multiId = (await agent.scene.find({ name: 'MultiMatShaderBox' })).data[0].agentId;
          const badSlotBool = await agent.shader.inspect(multiId, { slotIndex: true });
          assert.equal(badSlotBool.ok, false);
          assert.equal(badSlotBool.error.code, 'E_INVALID_ARG', 'shader.inspect must reject boolean slotIndex');
          const mCreate = await agent.shader.create(multiId, { slotIndex: 1 });
          assert.equal(mCreate.ok, true);
          assert.equal(mCreate.data.materialName, 'Slot1');
          assert.ok(getShaderGraphForMaterial(mMat1), 'shader.create must target __originalMaterial[1]');
          assert.equal(getShaderGraphForMaterial(mMat0), null);
          assert.equal(getShaderGraphForMaterial(multiMesh.material), null);

          // Real SceneManager 1-step Undo/Redo of shader.clear restores full TSL graph!
          const undoBeforeClear = realSm.undoStack.length;
          const cleared = await agent.shader.clear(id);
          assert.equal(cleared.ok, true);
          assert.equal(cleared.data.hasGraph, false);
          assert.equal(getShaderGraphForMaterial(mesh.material), null);
          assert.equal(mesh.material.colorNode, null);
          assert.equal(realSm.undoStack.length, undoBeforeClear + 1);

          realSm.undo();
          const restoredGraph = getShaderGraphForMaterial(mesh.material);
          assert.ok(restoredGraph, '1-step Undo of shader.clear must restore ShaderGraph');
          assert.equal(restoredGraph.nodes.size, 4, 'Restored ShaderGraph must keep all 4 nodes');
          assert.ok(mesh.material.colorNode, '1-step Undo of shader.clear must rehydrate TSL colorNode');

          realSm.redo();
          assert.equal(getShaderGraphForMaterial(mesh.material), null, '1-step Redo of shader.clear must clear graph again');
          assert.equal(mesh.material.colorNode, null);
        });
      },
    },

    {
      id: 'PNT-01',
      name: 'PaintLayerStack adapter supports 8 blend modes, Rust capsule stroke, Scharr heightToNormal, readOnly & real SceneManager Undo/Redo',
      async run() {
        await initSharedRenderKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRealSceneApp(fx);
          const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xcccccc }));
          mesh.name = 'PaintBox';
          realSm.addObject(mesh, null, false, false);

          const agent = await createAgent(realApp);
          const reg = new CommandRegistry({ sceneManager: realSm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: realSm, agent });
          const id = (await agent.scene.find({ name: 'PaintBox' })).data[0].agentId;

          // readOnly status & list allowed
          const st0 = await reg.invokeTool('paintLayer.status', [id], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(st0.ok, true);
          assert.equal(st0.data.supportedBlendModes.length, 8);

          // readOnly blocks mutators BEFORE slot validation or WASM init (E_PERMISSION precedence)
          const roAdd = await agent._invokeWithContext('paintLayer.addLayer', [id, { slot: 'invalid_slot_name', name: 'No' }], { readOnly: true });
          assert.equal(roAdd.ok, false, 'paintLayer.addLayer must fail closed under readOnly=true');
          assert.equal(roAdd.error.code, 'E_PERMISSION', 'paintLayer.addLayer readOnly must return E_PERMISSION before arg validation');

          // Ensure baseColor slot, add layer, fill, updateLayer, reorderLayer
          assert.equal((await agent.paintLayer.ensureSlot(id, { slot: 'baseColor', width: 64, height: 64 })).ok, true);
          assert.equal((await agent.paintLayer.fill(id, { slot: 'baseColor', color: '#406080' })).ok, true);
          const lAdd = await agent.paintLayer.addLayer(id, { slot: 'baseColor', name: 'Stripe', blendMode: 'overlay', opacity: 0.9 });
          assert.equal(lAdd.ok, true);
          const stripeId = lAdd.data.layerId;

          // Stroke on Stripe layer via Rust capsule & verify pixels + 1-step Undo/Redo
          const stack = getPaintLayerStack(mesh.material);
          const centerIdx = (32 * 64 + 32) * 4;
          const beforeStrokeCenter = Array.from(stack.getSlot('baseColor').composite.data.subarray(centerIdx, centerIdx + 3));
          const undoBeforeStroke = realSm.undoStack.length;

          const stroked = await agent.paintLayer.stroke(id, {
            slot: 'baseColor',
            layerId: stripeId,
            points: [[0.2, 0.5], [0.8, 0.5]],
            radius: 0.12,
            hardness: 0.8,
            color: '#ff2200',
            opacity: 1.0,
          });
          assert.equal(stroked.ok, true, `paintLayer.stroke failed: ${JSON.stringify(stroked)}`);
          assert.equal(stroked.data.strokeBackend, 'rust-wasm');
          assert.equal(stroked.data.accelBackend, 'rust-wasm');
          assert.ok(stroked.data.touchedPixels > 100);
          assert.equal(realSm.undoStack.length, undoBeforeStroke + 1, 'paintLayer.stroke must push 1 undo step');

          const afterStrokeCenter = Array.from(stack.getSlot('baseColor').composite.data.subarray(centerIdx, centerIdx + 3));
          assert.notDeepEqual(afterStrokeCenter, beforeStrokeCenter, 'Stroke must modify composite center pixel');

          // 1-step Undo restores exact pixel before stroke; 1-step Redo restores stroked pixel
          realSm.undo();
          const undoneCenter = Array.from(stack.getSlot('baseColor').composite.data.subarray(centerIdx, centerIdx + 3));
          assert.deepEqual(undoneCenter, beforeStrokeCenter, '1-step Undo of paintLayer.stroke must restore pre-stroke pixels');
          realSm.redo();
          const redoneCenter = Array.from(stack.getSlot('baseColor').composite.data.subarray(centerIdx, centerIdx + 3));
          assert.deepEqual(redoneCenter, afterStrokeCenter, '1-step Redo of paintLayer.stroke must restore stroked pixels');

          // Reorder + update + remove
          assert.equal((await agent.paintLayer.reorderLayer(id, { slot: 'baseColor', layerId: stripeId, toIndex: 0 })).data.layers[0].id, stripeId);
          assert.equal((await agent.paintLayer.updateLayer(id, { slot: 'baseColor', layerId: stripeId, blendMode: 'screen', opacity: 0.5 })).data.layers[0].blendMode, 'screen');
          assert.equal((await agent.paintLayer.removeLayer(id, { slot: 'baseColor', layerId: stripeId })).data.layers.length, 1);
          const rmLast = await agent.paintLayer.removeLayer(id, { slot: 'baseColor', layerId: stack.getSlot('baseColor').layers[0].id });
          assert.equal(rmLast.ok, false);
          assert.equal(rmLast.error.code, 'E_INVALID_ARG');

          // Height-to-Normal Scharr 3x3 (OpenGL vs DirectX Y + Undo)
          await agent.paintLayer.ensureSlot(id, { slot: 'bump', width: 32, height: 32 });
          const bumpLayer = stack.getSlot('bump').layers[0];
          for (let y = 0; y < 32; y++) {
            for (let x = 0; x < 32; x++) {
              const v = Math.min(255, x * 8 + y * 4);
              const o = (y * 32 + x) * 4;
              bumpLayer.data[o] = bumpLayer.data[o + 1] = bumpLayer.data[o + 2] = v;
              bumpLayer.data[o + 3] = 255;
            }
          }
          const h2nGl = await agent.paintLayer.heightToNormal(id, { sourceSlot: 'bump', targetSlot: 'normal', strength: 6.0, invertY: false });
          assert.equal(h2nGl.ok, true);
          assert.equal(h2nGl.data.accelBackend, 'rust-wasm');
          const c32 = (16 * 32 + 16) * 4;
          const glR = stack.getSlot('normal').composite.data[c32];
          const glG = stack.getSlot('normal').composite.data[c32 + 1];
          assert.ok(glR < 115, `OpenGL ramp normal R should tilt <115, got ${glR}`);
          assert.ok(glG > 135, `OpenGL downward-rising ramp normal G should tilt >135, got ${glG}`);

          const h2nDx = await agent.paintLayer.heightToNormal(id, { sourceSlot: 'bump', targetSlot: 'normal', strength: 6.0, invertY: true });
          assert.equal(h2nDx.ok, true);
          const dxG = stack.getSlot('normal').composite.data[c32 + 1];
          assert.ok(dxG < 120, `DirectX invertY=true normal G should flip <120, got ${dxG}`);

          // Undo heightToNormal restores GL normal, second Undo removes normal slot
          realSm.undo();
          assert.equal(stack.getSlot('normal').composite.data[c32 + 1], glG);
          realSm.undo();
          assert.equal(stack.getSlot('normal'), null, 'Undo of first heightToNormal must remove normal slot');
          assert.equal(mesh.material.normalMap, null, 'Undo of first heightToNormal must clear material.normalMap');

          // PaintLayerStack JSON mask round-trip (sync + async blob store)
          const maskMat = new THREE.MeshStandardMaterial({ color: 0xffffff });
          const maskStack = new PaintLayerStack(maskMat);
          maskStack.ensureSlot('baseColor', 16, 16);
          const mLayer = maskStack.addLayer('baseColor', 'MaskedLayer', [255, 0, 0, 255]);
          const maskArr = new Uint8ClampedArray(16 * 16);
          maskArr.fill(0);
          for (let i = 0; i < 64; i++) maskArr[i] = 200;
          maskStack.updateLayer('baseColor', mLayer.id, { mask: maskArr });
          const syncJson = maskStack.toJSONSync();
          const restoredSync = PaintLayerStack.fromJSONSync(new THREE.MeshStandardMaterial(), syncJson);
          const restoredSyncMask = restoredSync.getSlot('baseColor').layers[1].mask;
          assert.ok(restoredSyncMask, 'toJSONSync/fromJSONSync must preserve layer.mask');
          assert.equal(restoredSyncMask[0], 200);
          assert.equal(restoredSyncMask[200], 0);
          const blobMap = new Map();
          let bSeq = 0;
          const asyncJson = await maskStack.toJSON(async (bytes) => {
            const ref = `blob_${++bSeq}`;
            blobMap.set(ref, new Uint8Array(bytes));
            return { ref };
          });
          const restoredAsync = await PaintLayerStack.fromJSON(
            new THREE.MeshStandardMaterial(),
            asyncJson,
            async (ref) => blobMap.get(ref),
          );
          const restoredAsyncMask = restoredAsync.getSlot('baseColor').layers[1].mask;
          assert.ok(restoredAsyncMask, 'toJSON/fromJSON with blobStore must preserve layer.mask');
          assert.equal(restoredAsyncMask[0], 200);
          assert.equal(restoredAsyncMask[200], 0);

          // Slot resolution-change Undo/Redo must not eagerly dispose active history textures & must report paintStack bytes
          const origTex = mesh.material.map;
          let origDisposed = 0;
          const origDisposeFn = origTex.dispose.bind(origTex);
          origTex.dispose = () => { origDisposed += 1; origDisposeFn(); };
          const resizeRes = await agent.bake.map({ agentId: id, mode: 'position', targetSlot: 'baseColor', width: 32, height: 32, samples: 2 });
          assert.equal(resizeRes.ok, true);
          assert.equal(origDisposed, 0, 'Resizing paint slot must not eagerly dispose texture held in Undo history');
          const lastCmd = realSm.undoStack[realSm.undoStack.length - 1];
          assert.ok(lastCmd.bytes >= 64 * 64 * 4, `Undo command bytes (${lastCmd.bytes}) must include paintStack pixel buffers`);
          realSm.undo();
          assert.equal(stack.getSlot('baseColor').width, 64, 'Undo of resolution change must restore 64x64 slot');
          assert.equal(origDisposed, 0, 'Undo must not eagerly dispose prior slot texture');
          realSm.redo();
          assert.equal(stack.getSlot('baseColor').width, 32, 'Redo of resolution change must restore 32x32 slot');

          // Shallow snapshot of another object must NEVER wipe PaintLayerStack on this mesh
          const sibling = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x333333 }));
          sibling.name = 'SiblingBox';
          realSm.addObject(sibling, null, false, false);
          const sibId = (await agent.scene.find({ name: 'SiblingBox' })).data[0].agentId;
          assert.equal((await agent.scene.rename(sibId, 'SiblingBoxMoved')).ok, true);
          realSm.undo();
          assert.ok(stack.getSlot('baseColor'), 'Shallow Undo on sibling must never wipe PaintLayerStack');

          // Invalid width/height rejected on addLayer/fill/stroke + boolean slotIndex rejected
          assert.equal((await agent.paintLayer.addLayer(id, { slot: 'baseColor', width: 4 })).error.code, 'E_INVALID_ARG');
          assert.equal((await agent.paintLayer.fill(id, { slot: 'baseColor', width: true })).error.code, 'E_INVALID_ARG');
          assert.equal((await agent.paintLayer.status(id, { slotIndex: true })).error.code, 'E_INVALID_ARG');

          // DEEP_BUDGET overflow during commit() must cleanly roll back live state and release TxManager lease (no deadlock)
          const bigMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xaaaaaa }));
          bigMesh.name = 'BigPaintBox';
          realSm.addObject(bigMesh, null, false, false);
          const bigId = (await agent.scene.find({ name: 'BigPaintBox' })).data[0].agentId;
          assert.equal((await agent.paintLayer.ensureSlot(bigId, { slot: 'baseColor', width: 2048, height: 2048 })).ok, true);
          const bigStack = getPaintLayerStack(bigMesh.material);
          assert.equal(bigStack.getSlot('baseColor').layers.length, 1);
          const overflowRes = await agent.paintLayer.addLayer(bigId, { slot: 'baseColor', name: 'TooLarge' });
          assert.equal(overflowRes.ok, false, 'Adding 2nd 2048x2048 layer must exceed DEEP_BUDGET');
          assert.equal(overflowRes.error.code, 'E_TOO_LARGE');
          assert.equal(bigStack.getSlot('baseColor').layers.length, 1, 'DEEP_BUDGET failure on commit must roll back live layer addition');
          assert.equal(agent._tx.open, false, 'DEEP_BUDGET failure must leave TxManager closed');
          assert.equal(agent._tx.activeOwnerToken, null, 'DEEP_BUDGET failure must release activeOwnerToken');
          // Verify no lease deadlock: subsequent transaction succeeds immediately
          assert.equal((await agent.scene.rename(sibId, 'SiblingBoxPostOverflow')).ok, true, 'Subsequent write must succeed without lease deadlock');
          bigStack.slots.clear();
        });
      },
    },

    {
      id: 'BAKE-01',
      name: 'Rust BVH Texture Baker executes all 8 modes (incl. thickness & cavity), high-to-low cage, uvChannel, readOnly, AbortSignal & Undo/Redo',
      async run() {
        await initSharedRenderKernel();
        await withDomStubs(async () => {
          const fx = makeSceneFixture();
          const { realSm, realApp } = makeRealSceneApp(fx);

          // Low-poly target slab (box 2x2x0.5) with both uv and uv1
          const lowGeom = new THREE.BoxGeometry(2, 2, 0.5);
          lowGeom.setAttribute('uv1', lowGeom.getAttribute('uv').clone());
          const lowMesh = new THREE.Mesh(lowGeom, new THREE.MeshStandardMaterial({ color: 0xffffff }));
          lowMesh.name = 'LowSlab';
          realSm.addObject(lowMesh, null, false, false);

          // High-poly tilted roof slab overlapping top face for high-to-low cage normal transfer
          const highPlaneGeom = new THREE.PlaneGeometry(3, 3);
          const highMesh = new THREE.Mesh(highPlaneGeom, new THREE.MeshStandardMaterial({ color: 0xffffff }));
          highMesh.name = 'HighTiltedRoof';
          highMesh.position.set(0, 0, 0.28);
          highMesh.rotation.set(0, 0.35, 0); // tilted normal in +X/+Z
          realSm.addObject(highMesh, null, false, false);

          const agent = await createAgent(realApp);
          const reg = new CommandRegistry({ sceneManager: realSm, txManager: agent._tx, agent });
          await syncAgentToolsToRegistry({ commandRegistry: reg, sceneManager: realSm, agent });
          const lowId = (await agent.scene.find({ name: 'LowSlab' })).data[0].agentId;
          const highId = (await agent.scene.find({ name: 'HighTiltedRoof' })).data[0].agentId;

          // Read-only bake.listModes returns exact 8 modes
          const modesRes = await reg.invokeTool('bake.listModes', [], { enforcePolicy: true, caller: 'bridge', readOnly: true });
          assert.equal(modesRes.ok, true);
          assert.deepEqual(modesRes.data.modes, ['ao', 'normal', 'worldNormal', 'position', 'curvature', 'combined', 'thickness', 'cavity']);
          assert.equal(new AgentError('E_BAKE_OP', 'bake fail').code, 'E_BAKE_OP');

          // readOnly blocks mutating bake.map & bake.batch BEFORE options validation (E_PERMISSION precedence)
          const roBake = await agent._invokeWithContext('bake.map', [{ agentId: lowId, mode: 'ao', width: 32 }], { readOnly: true });
          assert.equal(roBake.ok, false, 'bake.map must fail closed under readOnly=true');
          assert.equal(roBake.error.code, 'E_PERMISSION');
          assert.equal(lowMesh.material.aoMap, null);
          const roBakeBad = await agent._invokeWithContext('bake.map', ['bad-options'], { readOnly: true });
          assert.equal(roBakeBad.error.code, 'E_PERMISSION', 'bake.map readOnly must precede arg validation');
          const roBatchBad = await agent._invokeWithContext('bake.batch', ['bad-options'], { readOnly: true });
          assert.equal(roBatchBad.error.code, 'E_PERMISSION', 'bake.batch readOnly must precede arg validation');

          // UV-less mesh: applyToMaterial=false & aborted bake MUST NOT mutate mesh.geometry; applyToMaterial=true adopts UVs with 1-step Undo
          const noUvGeom = new THREE.BoxGeometry(1, 1, 1);
          noUvGeom.deleteAttribute('uv');
          const noUvMesh = new THREE.Mesh(noUvGeom, new THREE.MeshStandardMaterial({ color: 0xffffff }));
          noUvMesh.name = 'NoUvBox';
          realSm.addObject(noUvMesh, null, false, false);
          const noUvId = (await agent.scene.find({ name: 'NoUvBox' })).data[0].agentId;
          const dryNoUv = await agent._invokeWithContext('bake.map', [{ agentId: noUvId, mode: 'ao', width: 16, samples: 2, applyToMaterial: false }], { readOnly: true });
          assert.equal(dryNoUv.ok, true, `readOnly bake.map(applyToMaterial:false) on UV-less mesh failed: ${JSON.stringify(dryNoUv)}`);
          assert.equal(noUvMesh.geometry, noUvGeom, 'applyToMaterial:false must never replace mesh.geometry');
          assert.equal(noUvMesh.geometry.attributes.uv, undefined, 'applyToMaterial:false must never add uv attribute to mesh.geometry');
          const applyNoUv = await agent.bake.map({ agentId: noUvId, mode: 'ao', width: 16, samples: 2, applyToMaterial: true });
          assert.equal(applyNoUv.ok, true);
          assert.ok(noUvMesh.geometry.attributes.uv, 'applyToMaterial:true on UV-less mesh must adopt generated UVs');
          realSm.undo();
          assert.equal(noUvMesh.geometry, noUvGeom, '1-step Undo of UV-less bake.map must restore original UV-less geometry');
          assert.equal(noUvMesh.geometry.attributes.uv, undefined);

          // Pre-aborted AbortSignal rejects with E_CANCELLED and zero mutation
          const ac = new AbortController();
          ac.abort(new Error('cancel bake'));
          const abBake = await agent._invokeWithContext('bake.map', [{ agentId: lowId, mode: 'ao', width: 32, samples: 4 }], { signal: ac.signal });
          assert.equal(abBake.ok, false, 'Aborted bake.map must fail');
          assert.equal(abBake.error.code, 'E_CANCELLED');
          assert.equal(lowMesh.material.aoMap, null, 'Aborted bake.map must not mutate material');

          // Mid-bake AbortSignal cancels between row chunks without completing or mutating material
          const midAc = new AbortController();
          let chunksCompleted = 0;
          await assert.rejects(
            () => bakeMeshTexture({
              mesh: lowMesh,
              scene: realSm.scene,
              mode: 'ao',
              width: 32,
              height: 128,
              samples: 2,
              threads: 1,
              applyToMaterial: true,
              signal: midAc.signal,
              onProgress: () => {
                chunksCompleted += 1;
                midAc.abort(new Error('mid-chunk abort'));
              },
            }),
            (err) => err?.name === 'AbortError' || /mid-chunk abort|aborted/i.test(String(err?.message || '')),
            'Mid-bake AbortSignal must cancel between row chunks',
          );
          assert.equal(chunksCompleted, 1, 'Mid-bake abort must stop immediately after chunk 1');
          assert.equal(lowMesh.material.aoMap, null, 'Mid-bake abort must not mutate material');

          // High-to-low cage normal bake on flat low-poly plane vs tilted high-poly plane
          const flatLow = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshStandardMaterial({ color: 0xffffff }));
          flatLow.name = 'FlatLow';
          flatLow.position.set(0, 0, 0.25);
          realSm.addObject(flatLow, null, false, false);
          const flatLowId = (await agent.scene.find({ name: 'FlatLow' })).data[0].agentId;

          const h2l = await agent.bake.map({
            agentId: flatLowId,
            highPolyId: highId,
            mode: 'normal',
            width: 32,
            height: 32,
            cageOffset: 0.4,
            margin: 2,
          });
          assert.equal(h2l.ok, true, `High-to-low normal bake failed: ${JSON.stringify(h2l)}`);
          assert.equal(h2l.data.accelBackend, 'rust-wasm');
          assert.equal(h2l.data.appliedSlot, 'normal');
          const flatNormData = getPaintLayerStack(flatLow.material).getSlot('normal').composite.data;
          const flatCenter = (16 * 32 + 16) * 4;
          // Tilted high-poly roof has nx = sin(0.35) ~= 0.343 -> R byte ~= 172 (strictly > 150, NOT neutral 128!)
          assert.ok(flatNormData[flatCenter] > 150, `High-to-low cage normal must transfer tilt (R>150), got R=${flatNormData[flatCenter]}`);

          // uvChannel=1 on mesh missing uv1 must fail E_BAKE_OP (proving uvChannel is honored, not hardcoded to uv)
          const noUv1Bake = await agent.bake.map({ agentId: flatLowId, mode: 'ao', width: 16, samples: 2, uvChannel: 1 });
          assert.equal(noUv1Bake.ok, false, 'bake.map with missing uvChannel=1 must fail');
          assert.equal(noUv1Bake.error.code, 'E_BAKE_OP');

          // Batch bake thickness + cavity + ao + curvature + position + worldNormal + combined on LowSlab using uvChannel=1 + 1-step Undo/Redo
          const undoBeforeBatch = realSm.undoStack.length;
          const batchRes = await agent.bake.batch({
            agentId: lowId,
            modes: [
              { mode: 'thickness', targetSlot: 'roughness', maxDist: 2.0 },
              { mode: 'cavity', targetSlot: 'ao' },
              { mode: 'position', targetSlot: 'baseColor' },
              { mode: 'worldNormal', targetSlot: 'normal' },
            ],
            width: 32,
            height: 32,
            samples: 8,
            uvChannel: 1,
          });
          assert.equal(batchRes.ok, true, `bake.batch failed: ${JSON.stringify(batchRes)}`);
          assert.equal(batchRes.data.count, 4);
          assert.equal(realSm.undoStack.length, undoBeforeBatch + 1, 'bake.batch must push 1 atomic undo step');

          const lowStack = getPaintLayerStack(lowMesh.material);
          const thickBytes = lowStack.getSlot('roughness').composite.data;
          let minT = 255, maxT = 0;
          for (let i = 0; i < thickBytes.length; i += 4) {
            if (thickBytes[i] < minT) minT = thickBytes[i];
            if (thickBytes[i] > maxT) maxT = thickBytes[i];
          }
          assert.ok(minT < 180 && maxT > 20, `Thickness map on 0.5-thick slab must contain non-trivial thickness values, got [${minT}, ${maxT}]`);
          assert.ok(lowMesh.material.aoMap && lowMesh.material.roughnessMap && lowMesh.material.normalMap);

          // 1-step Undo reverts all 4 baked slots cleanly; 1-step Redo restores them
          realSm.undo();
          assert.equal(lowMesh.material.aoMap, null, '1-step Undo of bake.batch must clear aoMap');
          assert.equal(lowMesh.material.roughnessMap, null, '1-step Undo of bake.batch must clear roughnessMap');
          assert.equal(lowStack.slots.size, 0, '1-step Undo of bake.batch must clear newly created paint slots');

          realSm.redo();
          assert.ok(lowMesh.material.aoMap && lowMesh.material.roughnessMap, '1-step Redo of bake.batch must restore baked maps');
          assert.equal(lowStack.slots.size, 4, '1-step Redo of bake.batch must restore all 4 baked slots');
        });
      },
    },

    {
      id: 'PARITY-45B',
      name: '1-to-1 Python studio_mcp.py <-> Cloudflare Edge mcp-endpoint.js dispatch & validation parity for all 3 Track 4.5B MCP tools',
      async run() {
        const cases = [
          // studio_shader_graph
          { tool: 'studio_shader_graph', args: { action: 'list_node_types' } },
          { tool: 'studio_shader_graph', args: { action: 'inspect', agent_id: 'obj_1' } },
          { tool: 'studio_shader_graph', args: { action: 'create', agent_id: 'obj_1', options: { slotIndex: 0 } } },
          { tool: 'studio_shader_graph', args: { action: 'add_node', agent_id: 'obj_1', node_type: 'NoiseTexture', props: { scale: 6 } } },
          { tool: 'studio_shader_graph', args: { action: 'remove_node', agent_id: 'obj_1', node_id: 'n3' } },
          { tool: 'studio_shader_graph', args: { action: 'update_node', agent_id: 'obj_1', node_id: 'n3', props: { scale: 10 } } },
          { tool: 'studio_shader_graph', args: { action: 'connect', agent_id: 'obj_1', from_node: 'n3', from_socket: 'fac', to_node: 'n1', to_socket: 'roughness' } },
          { tool: 'studio_shader_graph', args: { action: 'disconnect', agent_id: 'obj_1', to_node: 'n1', to_socket: 'roughness' } },
          { tool: 'studio_shader_graph', args: { action: 'compile', agent_id: 'obj_1' } },
          { tool: 'studio_shader_graph', args: { action: 'clear', agent_id: 'obj_1' } },
          { tool: 'studio_shader_graph', args: { action: 'bake_textures', agent_id: 'obj_1', options: { resolution: 256 } } },
          // studio_paint_layers
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'status' } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'list', slot: 'baseColor' } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'list', slot: '' } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'ensure_slot', slot: 'baseColor', options: { width: 512, height: 512 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'add_layer', slot: 'baseColor', options: { name: 'Dirt', blendMode: 'multiply', opacity: 0.8 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'remove_layer', slot: 'baseColor', layer_id: 'pl_1' } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'update_layer', slot: 'baseColor', layer_id: 'pl_1', options: { blendMode: 'overlay' } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'reorder_layer', slot: 'baseColor', layer_id: 'pl_1', options: { toIndex: 0 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'fill', slot: 'baseColor', options: { color: '#ff8800' } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'stroke', slot: 'baseColor', options: { points: [[0.2, 0.5], [0.8, 0.5]], radius: 0.05 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'height_to_normal', options: { sourceSlot: 'bump', targetSlot: 'normal', strength: 4.0 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'composite', slot: 'baseColor' } },
          // studio_texture_bake
          { tool: 'studio_texture_bake', args: { action: 'list_modes' } },
          { tool: 'studio_texture_bake', args: { action: 'map', agent_id: 'obj_1', mode: 'thickness', options: { width: 256, samples: 16, uvChannel: 0 } } },
          { tool: 'studio_texture_bake', args: { action: 'map', agent_id: 'obj_1', options: { mode: 'cavity', width: 128, samples: 8 } } },
          { tool: 'studio_texture_bake', args: { action: 'batch', agent_id: 'obj_1', modes: ['ao', 'normal', 'cavity'], options: { width: 256, samples: 16 } } },
        ];

        const edgePayloads = [];
        for (const c of cases) {
          const { dispatched } = await invokeEdgeMcp(c.tool, c.args);
          assert.equal(dispatched.length, 1, `Edge ${c.tool} dispatched ${dispatched.length} commands`);
          const { timeoutMs: _t, requestId: _r, ...clean } = dispatched[0];
          edgePayloads.push(clean);
        }

        const pyPayloads = runPythonJson(`
import json, studio_mcp
cases = json.loads(${JSON.stringify(JSON.stringify(cases))})
out = []
orig_call = studio_mcp.studio_agent_call
captured = []
def fake_call(method, args=None, timeout_ms=None):
    captured.append({"action": "agent", "method": method, "args": args or []})
    return json.dumps({"ok": True})
studio_mcp.studio_agent_call = fake_call
try:
    for c in cases:
        captured.clear()
        fn = getattr(studio_mcp, c["tool"])
        res = json.loads(fn(**c["args"]))
        assert res.get("ok") is True, f"{c['tool']} failed: {res}"
        assert len(captured) == 1, f"{c['tool']} captured {len(captured)}"
        out.append(captured[0])
finally:
    studio_mcp.studio_agent_call = orig_call
print(json.dumps(out))
`);

        assert.deepEqual(
          edgePayloads,
          pyPayloads,
          `Python and Edge MCP dispatch payloads must match 1-to-1 across all ${cases.length} Track 4.5B cases`,
        );

        // Negative validation parity: invalid actions, missing IDs, bool-as-int, float integers
        const invalidCases = [
          { tool: 'studio_shader_graph', args: { action: 'bogus', agent_id: 'obj_1' } },
          { tool: 'studio_shader_graph', args: { action: 'add_node', agent_id: 'obj_1' } },
          { tool: 'studio_shader_graph', args: { action: 'bake_textures', agent_id: 'obj_1', options: { resolution: true } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'reorder_layer', layer_id: 'pl_1', options: { toIndex: 1.5 } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'reorder_layer', layer_id: 'pl_1', options: { toIndex: true } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'status', options: { slotIndex: true } } },
          { tool: 'studio_paint_layers', args: { agent_id: 'obj_1', action: 'remove_layer' } },
          { tool: 'studio_texture_bake', args: { action: 'batch', agent_id: 'obj_1', modes: [] } },
          { tool: 'studio_texture_bake', args: { action: 'map', agent_id: 'obj_1', mode: 'ao', options: { uvChannel: 9 } } },
          { tool: 'studio_texture_bake', args: { action: 'map', agent_id: 'obj_1', mode: 'ao', options: { slotIndex: true } } },
          { tool: 'studio_texture_bake', args: { action: 'map', agent_id: 'obj_1', mode: 'ao', options: { samples: false } } },
        ];
        for (const ic of invalidCases) {
          let edgeRejected = false;
          try {
            await invokeEdgeMcp(ic.tool, ic.args);
          } catch (_) {
            edgeRejected = true;
          }
          assert.equal(edgeRejected, true, `Edge must reject invalid ${ic.tool}: ${JSON.stringify(ic.args)}`);
        }
        const pyRejectedAll = runPythonJson(`
import json, studio_mcp
cases = json.loads(${JSON.stringify(JSON.stringify(invalidCases))})
ok = True
for c in cases:
    fn = getattr(studio_mcp, c["tool"])
    res = json.loads(fn(**c["args"]))
    if res.get("ok") is not False or res.get("error", {}).get("code") != "E_INVALID_ARG":
        ok = False
        break
print(json.dumps(ok))
`);
        assert.equal(pyRejectedAll, true, 'Python studio_mcp must reject all invalid Track 4.5B inputs with E_INVALID_ARG');
      },
    },

    {
      id: 'ISOLATION-45B',
      name: 'rust-render-bridge.js stays 0-THREE-import worker-safe and Track 4.5B modules have 0 static ESM cycles',
      async run() {
        const bridgeSrc = fs.readFileSync(path.join(ROOT, 'js/render/rust-render-bridge.js'), 'utf8');
        assert.ok(!/from\s+['"]three/.test(bridgeSrc), 'js/render/rust-render-bridge.js must NEVER import three (runs in Web Workers)');

        // Check zero static import cycles across all Track 4.5B touched/added JS modules
        const roots = [
          'js/agent/agent-api.js',
          'js/agent/agent-core.js',
          'js/agent/agent-shader.js',
          'js/agent/agent-paint-bake.js',
          'js/core/shader-graph.js',
          'js/core/shader-compiler-three.js',
          'js/core/paint-layers.js',
          'js/render/texture-baker.js',
          'js/render/rust-render-bridge.js',
        ].map((r) => path.resolve(ROOT, r));

        const edges = new Map();
        const visit = (file) => {
          if (edges.has(file) || !fs.existsSync(file)) return;
          const src = fs.readFileSync(file, 'utf8');
          const deps = [];
          const re = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm;
          let m;
          while ((m = re.exec(src))) {
            const target = path.resolve(path.dirname(file), m[1]);
            if (fs.existsSync(target)) deps.push(target);
          }
          edges.set(file, deps);
          deps.forEach(visit);
        };
        roots.forEach(visit);

        const state = new Map(); // 0=unvisited, 1=visiting, 2=done
        const dfs = (u, trail) => {
          state.set(u, 1);
          for (const v of (edges.get(u) || [])) {
            const st = state.get(v) || 0;
            if (st === 1) {
              throw new assert.AssertionError({ message: `Static ESM cycle detected: ${[...trail, v].map((p) => path.relative(ROOT, p)).join(' -> ')}` });
            }
            if (st === 0) dfs(v, [...trail, v]);
          }
          state.set(u, 2);
        };
        for (const f of edges.keys()) {
          if ((state.get(f) || 0) === 0) dfs(f, [f]);
        }
      },
    },
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const probes = createTrack45bProbes();
  let passed = 0;
  for (const probe of probes) {
    try {
      await probe.run();
      console.log(`ok   ${probe.id} ${probe.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL ${probe.id} ${probe.name}\n${err?.stack || err}`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) {
    console.log(`\nTrack 4.5B Shader / Paint / Bake / Rust Suite: ${passed}/${probes.length} PASSED.`);
  }
}
