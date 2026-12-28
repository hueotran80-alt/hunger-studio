// A mutation only counts if the exact modified branch ran and the intended assertion failed.
import assert from 'node:assert/strict';
import { disposeMutationLoader, withMutatedEsmCase } from './track4/esm_mutation_loader.mjs';
import { testCloudIntegrity } from './helpers/pre-ga-cloud.mjs';

const cases = [
  ['BANK_CLOCK', 'Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300', 'false'],
  ['BANK_SIGNED_TIME', 'cfg.sepay.webhookSecret, signedBody', 'raw', 'cfg.sepay.webhookSecret, '],
  ['ACCOUNT_GATE', '!acct || acct !== cfg.sepay.account', 'acct && acct !== cfg.sepay.account'],
  ['BANK_AMOUNT', '!validAmount(amount)', 'false'],
  ['PRICE_CONFIG', 'validAmount(minimum)', 'true'],
  ['LEMON_variant_mismatch', '!offer || !variant || variant !== offer.variant_id || variant !== existing.variant_id', 'false'],
  ['LEMON_currency_mismatch', '!currency || currency !== offer.currency || currency !== existing.currency', 'false'],
  ['LEMON_store_mismatch', '!cfg.lemon.storeId || providerId(attrs.store_id) !== cfg.lemon.storeId', 'false'],
  ['LEMON_invalid_total', '!validAmount(attrs.total)', 'false'],
  ['LEMON_underpaid', 'attrs.total < existing.minimum_amount', 'false'],
  ['AMOUNT_WIRE', 'p_paid_amount: attrs.total', 'null', 'p_paid_amount: '],
  ['AUTH_FALSE_SUCCESS', "err.code !== 'E_AUTH_USER_MISSING'", 'false'],
  ['AUTH_RECEIPT', 'removed.id !== identity.id', 'false'],
  ['CLEANUP', 'if (strict) throw err;', 'false', '', true],
];

async function run(suite) {
  let count = 0;
  await suite(async (_, fn) => { await fn(); count++; }, async (fetch, fn) => {
    const original = globalThis.fetch;
    globalThis.fetch = fetch;
    try { return await fn(); } finally { globalThis.fetch = original; }
  });
  assert.equal(count, 7);
}

try {
  await run(testCloudIntegrity);
  for (const [id, source, mutation, prefix = '', statement] of cases) {
    const spec = {
      id, targetFile: 'cloudflare/cloud-bff.js', anchor: new RegExp(RegExp.escape(source)),
      replace: hit => statement ? hit + ';' : prefix + '(' + hit + ', ' + mutation + ')',
    };
    await withMutatedEsmCase(spec, async ({ deps, getActivationCount }) => {
      await assert.rejects(run(deps.testCloudIntegrity), err =>
        err instanceof assert.AssertionError && err.message.startsWith('SEC10_' + id), id);
      assert.ok(getActivationCount() > 0, 'inactive mutant ' + id);
      console.log('kill SEC10_' + id);
    }, {
      mutatableSuffixes: ['/cloudflare/worker.js', '/cloudflare/cloud-bff.js'],
      loadDeps: load => load('tests/helpers/pre-ga-cloud.mjs'),
    });
  }
  await run(testCloudIntegrity);
  console.log('PASS ' + cases.length + ' Worker mutations, clean controls before and after');
} finally {
  disposeMutationLoader();
}
