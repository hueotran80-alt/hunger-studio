// Exercise the public Worker, signing fixture bytes independently of its HMAC implementation.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../../cloudflare/worker.js';

const uid = '2367a6f2-6bb2-4250-8880-bfb59d3d8627';
const identity = { id: uid, email: 'owner@example.invalid' };
const code = 'WBSCHECK123';
const origin = 'https://hunger.example/api/cloud/';
const secret = 'fixture-webhook';
const env = {
  SUPABASE_URL: 'https://billing.invalid', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_KEY: 'svc',
  SEPAY_BANK: 'MB', SEPAY_ACCOUNT: '0123456789', SEPAY_WEBHOOK_SECRET: secret,
  LEMONSQUEEZY_SIGNING_SECRET: secret, LEMONSQUEEZY_API_KEY: 'test-key', LEMONSQUEEZY_STORE_ID: '38',
  LEMONSQUEEZY_VARIANT_STARTER: '42', LEMONSQUEEZY_CURRENCY: 'USD', LEMONSQUEEZY_MIN_STARTER: '349',
};
const order = {
  user_id: uid, code, provider: 'lemonsqueezy', plan_id: 'starter', amount_vnd: 69000,
  currency: 'USD', minimum_amount: 349, variant_id: '42',
};
const attrs = { status: 'paid', store_id: 38, first_order_item: { variant_id: 42 }, currency: 'USD', total: 349 };

export function sepayHeaders(key, body, timestamp = Math.floor(Date.now() / 1000)) {
  const hash = createHmac('sha256', key).update(timestamp + '.').update(body).digest('hex');
  return { 'X-SePay-Timestamp': String(timestamp), 'X-SePay-Signature': 'sha256=' + hash };
}

function request(path, data, config = env, signatureHeader) {
  const body = JSON.stringify(data);
  const headers = { 'Content-Type': 'application/json' };
  if (signatureHeader === 'X-SePay-Signature') Object.assign(headers, sepayHeaders(secret, body));
  else if (signatureHeader) headers[signatureHeader] = createHmac('sha256', secret).update(body).digest('hex');
  else headers.Authorization = 'Bearer test-session';
  return worker.fetch(new Request(origin + path, { method: 'POST', headers, body }), config);
}

function lemon(attributes, config, id = 'ls-9') {
  return request('webhook/lemonsqueezy', {
    meta: { event_name: 'order_created', custom_data: { payment_code: code } },
    data: { type: 'orders', id, attributes },
  }, config, 'X-Signature');
}

export async function testCloudIntegrity(test, withMockFetch) {
  await test('SEC10 bank account required before SePay RPC', async () => {
    const calls = [];
    await withMockFetch(async (url, init) => {
      calls.push([url, JSON.parse(init.body)]);
      return Response.json({ applied: true });
    }, async () => {
      const raw = JSON.stringify({ transferType: 'in', id: 77, transferAmount: 69000,
        accountNumber: env.SEPAY_ACCOUNT, content: 'Chuyển khoản ' + code }, null, 2);
      const send = (headers, body = raw, cfg = env) => worker.fetch(new Request(origin + 'webhook/sepay',
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }), cfg);
      const now = Math.floor(Date.now() / 1000);
      const signed = sepayHeaders(secret, raw, now);
      const unsignedTime = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
      for (const t of [now - 360, now + 360]) {
        assert.equal((await send(sepayHeaders(secret, raw, t))).status, 401, 'SEC10_BANK_CLOCK');
      }
      assert.equal((await send({ 'X-SePay-Signature': unsignedTime })).status, 401);
      assert.equal((await send({ ...signed, 'X-SePay-Signature': unsignedTime })).status, 401, 'SEC10_BANK_SIGNED_TIME');
      assert.equal((await send({ ...signed, 'X-SePay-Timestamp': String(now - 1) })).status, 401);
      assert.equal((await send(signed, raw + ' ')).status, 401);
      const apiKey = { ...env, SEPAY_API_KEY: 'fixture' };
      assert.equal((await send({ Authorization: 'Apikey fixture' }, raw, apiKey)).status, 401);
      assert.equal(calls.length, 0);
      assert.equal((await send(signed)).status, 200, 'SEC10_BANK_WIRE');
      assert.equal(calls.length, 1);
      const onlyKey = { ...apiKey, SEPAY_WEBHOOK_SECRET: '' };
      assert.equal((await send({ Authorization: 'Apikey fixture' }, raw, onlyKey)).status, 200);
      assert.equal(calls.length, 2);
      calls.length = 0;
      const sepay = (fields, config) => request('webhook/sepay', {
        transferType: 'in', id: 77, transferAmount: 69000, content: code, ...fields,
      }, config, 'X-SePay-Signature');
      for (const fields of [{}, { accountNumber: null }, { accountNumber: ' ', subAccount: ' ' },
        { accountNumber: '99', subAccount: env.SEPAY_ACCOUNT }, { accountNumber: [env.SEPAY_ACCOUNT] }]) {
        const res = await sepay(fields);
        const body = await res.json();
        assert.equal(calls.length, 0, 'SEC10_ACCOUNT_GATE');
        assert.equal(res.status, 200);
        assert.equal(body.applied, false);
        assert.equal(body.ignored, fields.accountNumber === '99' ? 'account_mismatch' : 'account_missing');
      }
      assert.equal((await sepay({ accountNumber: '1234' }, { ...env, SEPAY_ACCOUNT: '' })).status, 503);
      for (const transferAmount of [null, -1, 0, 1.5, '6.9e4', 2147483648]) {
        assert.equal((await (await sepay({ accountNumber: env.SEPAY_ACCOUNT, transferAmount })).json()).applied, false, 'SEC10_BANK_AMOUNT');
      }
      assert.equal(calls.length, 0);
      const ok = await sepay({ accountNumber: ' ', subAccount: env.SEPAY_ACCOUNT });
      assert.equal((await ok.json()).applied, true);
      assert.deepEqual(calls, [[env.SUPABASE_URL + '/rest/v1/rpc/cloud_mark_payment_paid', {
        p_code: code, p_external_id: '77', p_paid_amount: 69000, p_provider: 'sepay', p_currency: 'VND', p_variant_id: '',
      }]]);
    });
  });

  await test('SEC10 LemonSqueezy rejects mismatched orders before credit RPC', async () => {
    let row;
    const writes = [];
    await withMockFetch(async (url, init) => {
      if (init.method === 'GET' && url.includes('cloud_payments?code=eq.' + code)) return Response.json([row]);
      writes.push(url);
      return Response.json({ applied: true });
    }, async () => {
      for (const [why, fields, saved, config, id] of [
        ['variant_mismatch', { first_order_item: {} }], ['variant_mismatch', { first_order_item: { variant_id: '43' } }],
        ['variant_mismatch', {}, { variant_id: '' }], ['variant_mismatch', {}, {}, { LEMONSQUEEZY_VARIANT_STARTER: '' }],
        ['currency_mismatch', { currency: 'EUR' }], ['currency_mismatch', { currency: null }],
        ['currency_mismatch', {}, { currency: null }], ['invalid_total', { total: '349' }],
        ['invalid_total', { total: undefined }], ['invalid_total', { total: 349.5 }], ['invalid_total', { total: null }],
        ['invalid_total', { total: 0 }], ['invalid_total', { total: 2147483648 }],
        ['underpaid', { total: 348 }], ['invalid_price', {}, { minimum_amount: null }],
        ['store_mismatch', { store_id: 27 }], ['external_id_missing', {}, {}, {}, ''],
      ]) {
        row = { ...order, ...saved };
        const res = await lemon({ ...attrs, ...fields }, { ...env, ...config }, id);
        const body = await res.json();
        assert.deepEqual(writes, [], 'SEC10_LEMON_' + why);
        assert.equal(res.status, 200);
        assert.equal(body.applied, false);
        assert.equal(body.reason, why);
      }
      assert.equal((await lemon({ ...attrs, test_mode: true })).status, 403);
      assert.deepEqual(writes, []);
    });
  });

  await test('SEC10 valid USD and VND carry real amounts, currency and variant to SQL', async () => {
    for (const [currency, minimum] of [['USD', 349], ['VND', 69000]]) {
      const writes = [];
      await withMockFetch(async (url, init) => {
        if (init.method === 'GET') return Response.json([{ ...order, currency, minimum_amount: minimum }]);
        writes.push([url, JSON.parse(init.body)]);
        return Response.json({ applied: true, reason: 'credited', credits: 300 });
      }, async () => {
        const config = { ...env, LEMONSQUEEZY_CURRENCY: currency };
        const low = await lemon({ ...attrs, currency, total: minimum - 1 }, config);
        assert.deepEqual(writes, [], 'SEC10_MINIMUM');
        assert.equal((await low.json()).reason, 'underpaid');
        const paid = await lemon({ ...attrs, currency, total: minimum }, config);
        assert.equal((await paid.json()).applied, true);
        assert.deepEqual(writes, [[env.SUPABASE_URL + '/rest/v1/rpc/cloud_mark_payment_paid', {
          p_code: code, p_provider: 'lemonsqueezy', p_paid_amount: minimum, p_external_id: 'ls-9',
          p_currency: currency, p_variant_id: '42',
        }]], 'SEC10_AMOUNT_WIRE');
      });
    }
  });

  await test('SEC10 checkout freezes the price and rejects incomplete plans before writing', async () => {
    for (const config of [{ LEMONSQUEEZY_MIN_STARTER: '' }, { LEMONSQUEEZY_CURRENCY: '' }, {}]) {
      const status = await worker.fetch(new Request(origin + 'status'), {
        ...env, SEPAY_ACCOUNT: '', OAUTH_GOOGLE_ENABLED: '0', OAUTH_GITHUB_ENABLED: '0', ...config,
      });
      const body = await status.json();
      assert.equal(body.freeMode, true);
      assert.equal(body.billingEnabled, !Object.keys(config).length, 'SEC10_PRICE_CONFIG');
    }
    const created = [];
    const checkouts = [];
    // Each control has its own account and the real per-user ten-checkout rate limit.
    const buyer = { ...identity, id: crypto.randomUUID() };
    await withMockFetch(async (url, init) => {
      if (url.endsWith('/auth/v1/user')) return Response.json(buyer);
      if (url.includes('/rest/v1/cloud_users')) return Response.json([buyer]);
      if (url.includes('/rpc/cloud_')) return Response.json(0);
      if (url.endsWith('/rest/v1/cloud_payments')) {
        created.push(JSON.parse(init.body));
        return new Response(null, { status: 201 });
      }
      if (url.endsWith('/v1/checkouts')) {
        checkouts.push(JSON.parse(init.body).data);
        return Response.json({ data: { attributes: { url: 'https://test.invalid/pay' } } });
      }
      throw new Error('Unexpected checkout call');
    }, async () => {
      const checkout = (config, plan = 'starter') => request('checkout', { provider: 'lemonsqueezy', plan }, config);
      for (const value of ['', '0', '3.49', '349abc', '2147483648']) {
        assert.equal((await checkout({ ...env, LEMONSQUEEZY_MIN_STARTER: value })).status, 503, 'SEC10_PRICE_CONFIG');
      }
      assert.equal((await checkout(env, 'pro')).status, 503);
      assert.equal((await checkout({ ...env, LEMONSQUEEZY_CURRENCY: '' })).status, 503);
      assert.equal(created.length, 0);
      assert.equal((await checkout(env)).status, 200);
      assert.equal((await checkout({ ...env, LEMONSQUEEZY_CURRENCY: 'VND' })).status, 200);
      assert.deepEqual(created.map(p => [p.currency, p.minimum_amount, p.variant_id]),
        [['USD', 349, '42'], ['VND', 69000, '42']]);
      assert.equal(checkouts.length, 2);
      assert.equal(checkouts[0].relationships.variant.data.id, created[0].variant_id);
      assert.equal(checkouts[0].attributes.checkout_data.custom.payment_code, created[0].code);
      assert.equal(JSON.stringify(created).includes(identity.email), false);
    });
  });

  await testDeletion(test, withMockFetch);
}

async function testDeletion(test, withMockFetch) {
  const r2Key = 'user_uploads/' + uid + '/a.glb';
  const sbKey = uid + '/b.glb';
  async function simulate({ status = 200, receipt = {}, error = 'user_not_found', paths = [r2Key, sbKey], fail = '', confirm = 'DELETE' }) {
    const effects = [];
    const config = { ...env, HUNGER_ASSETS: { async delete(keys) {
      effects.push(['r2', keys]);
      if (fail === 'r2') throw new Error('storage failure');
    } } };
    const res = await withMockFetch(async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/auth/v1/user') return Response.json(identity);
      if (pathname === '/auth/v1/admin/users/' + uid && init.method === 'DELETE') {
        effects.push('auth');
        if (fail === 'network') throw new Error('network unavailable');
        if (status === 204) return new Response(null, { status });
        return Response.json(status < 300 ? receipt : { error_code: error, message: 'private-data' }, { status });
      }
      if (pathname === '/rest/v1/cloud_storage_cleanup' && searchParams.get('user_id') === 'eq.' + uid) {
        if (init.method === 'GET' && searchParams.get('limit') === '0') {
          return fail === 'schema' ? new Response('missing', { status: 404 }) : Response.json([]);
        }
        if (init.method === 'GET') return Response.json(paths.length ? [{ paths }] : []);
        if (init.method === 'DELETE') {
          effects.push('ack');
          return new Response(null, { status: fail === 'ack' ? 500 : 204 });
        }
      }
      if (pathname === '/rest/v1/cloud_users') {
        if (init.method === 'GET') return Response.json(effects.includes('auth') && fail !== 'profile' ? [] : [identity]);
        if (init.method === 'DELETE') effects.push('profile');
        else effects.push('upsert');
        return new Response(null, { status: 204 });
      }
      if (pathname.startsWith('/rest/v1/rpc/')) { effects.push('rpc'); return Response.json(0); }
      if (pathname === '/rest/v1/cloud_assets') return Response.json([{ storage_path: r2Key }]);
      if (pathname === '/storage/v1/object/shared-models' && init.method === 'DELETE') {
        effects.push(['supabase', JSON.parse(init.body).prefixes]);
        return Response.json([], { status: fail === 'storage' ? 500 : 200 });
      }
      effects.push('unexpected');
      throw new Error('Unexpected deletion call');
    }, () => request('me/delete', { confirm }, config));
    return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie'), effects };
  }

  await test('SEC10 Auth rejection preserves profile, assets and session', async () => {
    for (const options of [{ status: 202 }, { status: 401 }, { status: 403 }, { status: 500 }, { status: 404, error: 'route_missing' },
      { fail: 'network' }, { receipt: null }, { receipt: [] }, { receipt: { id: 'someone-else' } }, { receipt: { error: 'failed' } },
      { receipt: { error: 'failed', id: uid } }]) {
      const out = await simulate(options);
      assert.notEqual(out.body.deleted, true, 'receipt' in options ? 'SEC10_AUTH_RECEIPT' : 'SEC10_AUTH_FALSE_SUCCESS');
      assert.equal(out.status, 502, 'SEC10_AUTH_REJECTED');
      assert.equal(out.body.error.code, 'E_AUTH_DELETE');
      assert.equal(out.cookie, null);
      assert.equal(JSON.stringify(out.body).includes('private-data'), false);
      assert.deepEqual(out.effects, ['auth'], 'SEC10_AUTH_ORDER');
    }
    for (const [options, status] of [[{ confirm: 'NO' }, 400], [{ fail: 'schema' }, 503]]) {
      const out = await simulate(options);
      assert.equal(out.status, status);
      assert.deepEqual(out.effects, []);
    }
  });

  await test('SEC10 deletion handles user_not_found, both storage backends and more than 500 files', async () => {
    for (const [status, receipt] of [[200, {}], [200, identity], [204], [404]]) {
      const out = await simulate({ status, receipt });
      assert.equal(out.status, 200);
      assert.equal(out.body.deleted, true);
      assert.match(out.cookie, /Max-Age=0/);
      assert.deepEqual(out.effects, ['auth', ...(status === 404 ? ['profile'] : []),
        ['r2', [r2Key]], ['supabase', [sbKey]], 'ack']);
    }
    const paths = Array.from({ length: 1002 }, (_, i) => 'user_uploads/' + uid + '/' + i + '.glb');
    const many = await simulate({ paths });
    assert.equal(many.status, 200);
    const batches = many.effects.filter(e => e[0] === 'r2').map(e => e[1]);
    assert.ok(batches.every(keys => keys.length <= 1000));
    assert.deepEqual(batches.flat(), paths);
    assert.equal(many.effects.at(-1), 'ack');
  });

  await test('SEC10 failed cleanup is retriable and never reports deletion', async () => {
    for (const fail of ['r2', 'storage', 'profile', 'ack', 'wrong-owner']) {
      const out = await simulate({ fail, ...(fail === 'wrong-owner' ? { paths: ['user_uploads/other/item.glb'] } : {}) });
      assert.notEqual(out.body.deleted, true, 'SEC10_CLEANUP');
      assert.equal(out.status, 502);
      assert.equal(out.body.error.code, 'E_CLEANUP_PENDING');
      assert.match(out.cookie, /Max-Age=0/);
      if (fail !== 'ack') assert.ok(!out.effects.includes('ack'));
      if (['profile', 'wrong-owner'].includes(fail)) assert.deepEqual(out.effects, ['auth']);
    }
  });
}
