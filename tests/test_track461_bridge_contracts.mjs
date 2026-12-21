/**
 * Track 4.6.1 Bridge & Selection Contract Regression Gate (AUD-AGT-13):
 * Verifies 0 bypass of CommandRegistry for get_scene/screenshot/select,
 * O(1) get_scene at 300 and 1,000 objects, legacy ID round-trip,
 * locked/non-selectable selection preservation, DPR 1/2 & scale 1/0.5 screenshot parity,
 * and lifecycle timeout cleanup.
 */
import {
  probeFailClosedWithoutRegistry,
  probeUnconfirmedClearBlocked,
  probeGetSceneLargeScaleAndSchema,
  probeSelectionIdentityAndLockedGuard,
  probeScreenshotDprAndScaleParity,
  probeLifecycleTimeoutOnLegacyActions,
} from './track4/bridge_contracts_probes.mjs';
import {
  probeWireSerializationLargeScene,
  probeDeepHierarchyOver64,
  probeScreenshotInvalidPngFailClosed,
  probeVisualAndGlbNegativeControls,
} from './track4/bridge_contracts_probes_ext.mjs';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}\n${err?.stack || err}`);
    process.exitCode = 1;
  }
}

await test('AUD-AGT-13: get_scene fails closed E_DISABLED without CommandRegistry (0 bypass)', () => probeFailClosedWithoutRegistry('get_scene'));
await test('AUD-AGT-13: screenshot fails closed E_DISABLED without CommandRegistry (0 bypass)', () => probeFailClosedWithoutRegistry('screenshot'));
await test('AUD-AGT-13: select fails closed E_DISABLED without CommandRegistry (0 bypass)', () => probeFailClosedWithoutRegistry('select'));
await test('AUD-AGT-13: unconfirmed clear stays blocked E_CONFIRM_REQUIRED', () => probeUnconfirmedClearBlocked());
await test('AUD-AGT-13: get_scene is O(1) invoke with 300 objects (no 300/min rate limit hit) & preserves schema/hierarchy', () => probeGetSceneLargeScaleAndSchema(300));
await test('AUD-AGT-13: get_scene is O(1) invoke with 1,000 objects & avoids O(N^2) slowdown', () => probeGetSceneLargeScaleAndSchema(1000));
await test('AUD-AGT-13: get_scene.id -> select round-trip + locked/non-selectable/not-found/policy/tx preserve prior selection', () => probeSelectionIdentityAndLockedGuard());
await test('AUD-AGT-13: screenshot routes via observe.screenshot preserving clientWidth/clientHeight * scale across DPR 1 & 2', () => probeScreenshotDprAndScaleParity());
await test('AUD-AGT-13: legacy screenshot timeout returns E_TIMEOUT and cleans active map', () => probeLifecycleTimeoutOnLegacyActions());
await test('P1-01: production WS wire serialization preserves 306 objects (no 200-cap truncation) & keeps global 200-cap', () => probeWireSerializationLargeScene(306));
await test('P1-01: production WS wire serialization preserves 1,000 objects (head/mid/tail)', () => probeWireSerializationLargeScene(1000));
await test('P1-01: hierarchy >64 levels (80 nested groups) preserves leaf legacyId, parentId & select round-trip', () => probeDeepHierarchyOver64(80));
await test('P1-03: empty/corrupt/truncated PNG from observe.screenshot fails closed', () => probeScreenshotInvalidPngFailClosed());
await test('P1-03 & P1-04 negative controls: solid RGB(3,4,5), black AgX/white FC, white Inspect & BIN-stripped GLB are rejected', () => probeVisualAndGlbNegativeControls());

console.log(`\n${passed} TRACK 4.6.1 BRIDGE CONTRACT TESTS PASSED`);
