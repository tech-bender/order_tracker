// mainworld.js "Save sample" redaction. Loaded in node (no window), so only the pure helpers run. Synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { EXT } from './helpers.mjs';

function loadMain() {
  const module = { exports: {} };
  const ctx = vm.createContext({ module, URL, TextDecoder, console, location: { href: 'https://www.target.com/orders' } });
  const rp = path.join(EXT, 'lib/redact.js');
  if (fs.existsSync(rp)) vm.runInContext(fs.readFileSync(rp, 'utf8'), ctx, { filename: 'lib/redact.js' });
  vm.runInContext(fs.readFileSync(path.join(EXT, 'mainworld.js'), 'utf8'), ctx, { filename: 'mainworld.js' });
  return module.exports;
}
const entry = (url, body, extra = {}) => ({ via: 'fetch', url, method: 'GET', status: 200, headerNames: [], body, ...extra });

test('sign-in / token endpoints are never kept', () => {
  const m = loadMain();
  for (const u of [
    'https://gsp.target.com/gsp/authentications/v1/auth_codes',
    'https://www.target.com/login',
    'https://example.com/account/signin?x=1',
    'https://example.com/oauth2/v1/authorize',
    'https://example.com/api/token',
    'https://example.com/auth/session',
  ]) {
    assert.ok(m.isSensitiveUrl(u), u);
    m.keep(entry(u, '{"a":1}'));
  }
  assert.equal(m.sampleLog.length, 0);
  m.keep(entry('https://api.target.com/post_orders/v1/orders', '{"a":1}'));
  assert.equal(m.sampleLog.length, 1);
});

test('nested token-like keys are redacted, arrays included', () => {
  const m = loadMain();
  m.keep(entry('https://x.example/data', JSON.stringify({
    order: 1,
    accessToken: 'abc',
    nested: { Password: 'p', list: [{ cookie: 'c', ok: 2 }, { deep: { session_id: 's', Authorization: 'Bearer z', client_secret: 'q' } }] },
  })));
  const b = JSON.parse(m.sampleLog[0].body);
  assert.equal(b.order, 1);
  assert.equal(b.accessToken, '[redacted]');
  assert.equal(b.nested.Password, '[redacted]');
  assert.equal(b.nested.list[0].cookie, '[redacted]');
  assert.equal(b.nested.list[0].ok, 2);
  assert.deepEqual(b.nested.list[1].deep, { session_id: '[redacted]', Authorization: '[redacted]', client_secret: '[redacted]' });
  assert.ok(!m.sampleLog[0].body.includes('Bearer'));
});

test('URL query string and hash are stripped from logged URLs', () => {
  const m = loadMain();
  m.keep(entry('https://x.example/orders/list?key=SECRET&page=2#frag', '{}'));
  assert.equal(m.sampleLog[0].url, 'https://x.example/orders/list');
});

test('size cap: oversized body is not kept (marker only); unparseable text is dropped', () => {
  const m = loadMain();
  m.keep(entry('https://x.example/big', JSON.stringify({ t: 'x'.repeat(m.SAMPLE_BODY) })));
  assert.equal(m.sampleLog[0].truncated, true);
  assert.equal(m.sampleLog[0].body, '');
  m.keep(entry('https://x.example/unread', null));
  assert.equal(m.sampleLog[1].truncated, true);
  m.keep(entry('https://x.example/notjson', 'token=abc'));
  assert.equal(m.sampleLog[2].body, '');
});

test('size cap is applied before reading: content-length over cap never reads the body', async () => {
  const m = loadMain();
  let cloned = 0;
  const res = { headers: { get: () => String(m.SAMPLE_BODY + 1) }, clone() { cloned++; return {}; } };
  assert.equal(await m.readCapped(res, m.SAMPLE_BODY), null);
  assert.equal(cloned, 0);
  // streaming without content-length stops once the cap is passed
  let reads = 0;
  const stream = { getReader: () => ({ read: async () => { reads++; return { done: false, value: new Uint8Array(400) }; }, cancel: async () => {} }) };
  const res2 = { headers: { get: () => null }, clone: () => ({ body: stream }) };
  assert.equal(await m.readCapped(res2, 1000), null);
  assert.equal(reads, 3);
});

test('reader (Grab) log keeps the raw body; only the dump copy is redacted', () => {
  const m = loadMain();
  const body = JSON.stringify({ data: { token: 'keepme', n: 1 } });
  m.keep(entry('https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql?x=1', body));
  assert.equal(m.readerLog.length, 1);
  assert.equal(m.readerLog[0].body, body); // data path untouched
});

// ---------- round 2: value-based redaction, pairs, auth paths, final URL ----------
const HEX40 = 'a3f9c1d4e5b6a7980123456789abcdef01234567';
const B64 = 'dGhpcyBpcyBhIGxvbmcgc2VjcmV0IHZhbHVlIQ1234AbCd';
const JWTV = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlMTIzNDU';
const sampleBody = (m, obj, url = 'https://x.example/data') => { m.keep(entry(url, JSON.stringify(obj))); return m.sampleLog.at(-1).body; };

test('jwt key and jwt-shaped values are redacted', () => {
  const m = loadMain();
  const b = sampleBody(m, { jwt: 'whatever', note: `x ${JWTV} y`, api_key: 'k', apiKey: 'k2', n: 5 });
  assert.ok(!b.includes('eyJ') && !b.includes('whatever'));
  const o = JSON.parse(b);
  assert.equal(o.jwt, '[redacted]'); assert.equal(o.api_key, '[redacted]'); assert.equal(o.apiKey, '[redacted]'); assert.equal(o.n, 5);
});

test('bearer values and long token runs inside strings are redacted', () => {
  const m = loadMain();
  const b = sampleBody(m, { h: 'Bearer abc.def-ghi', blob: `id=${HEX40}`, b64: B64, hdr: 'Authorization: Bearer zzzz1234' });
  assert.ok(!b.includes('abc.def-ghi') && !b.includes(HEX40) && !b.includes(B64) && !b.includes('zzzz1234'));
});

test('stringified JSON blobs are re-parsed and redacted inside', () => {
  const m = loadMain();
  const b = sampleBody(m, { state: JSON.stringify({ user: { accessToken: 'plain', keep: 7 }, list: [{ nonce: 'n1' }] }) });
  assert.ok(!b.includes('plain') && !b.includes('n1'));
  const inner = JSON.parse(JSON.parse(b).state);
  assert.equal(inner.user.keep, 7);
  assert.equal(inner.user.accessToken, '[redacted]');
});

test('name/value and key/value pairs with a sensitive name redact the value', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, { headers: [{ name: 'X-Session', value: 'abc' }, { name: 'Accept', value: 'json' }], fields: [{ key: 'sid', value: 'q1' }] }));
  assert.equal(o.headers[0].value, '[redacted]');
  assert.equal(o.headers[1].value, 'json');
  assert.equal(o.fields[0].value, '[redacted]');
});

test('guest_auth path segment is sign-in and dropped; author/side keys survive', () => {
  const m = loadMain();
  for (const u of ['https://api.target.com/guest_auth/v1/x', 'https://x.example/v2/oauth2/y']) {
    assert.ok(m.isSensitiveUrl(u), u);
    m.keep(entry(u, '{"a":1}'));
  }
  assert.equal(m.sampleLog.length, 0);
  const o = JSON.parse(sampleBody(m, { author: 'Ann', side: 'L', inside: 1, consider: 2, sid: 'z', nonce: 'n' }));
  assert.deepEqual(o, { author: 'Ann', side: 'L', inside: 1, consider: 2, sid: '[redacted]', nonce: '[redacted]' });
});

test('classified by the final (redirected) URL as well as the requested one', () => {
  const m = loadMain();
  m.keep(entry('https://x.example/innocent', '{"a":1}', { finalUrl: 'https://gsp.target.com/redirect/ok?code=1' }));
  m.keep(entry('https://x.example/innocent2', '{"a":1}', { finalUrl: 'https://x.example/api/token/refresh' }));
  assert.equal(m.sampleLog.length, 0);
  m.keep(entry('https://x.example/innocent3', '{"a":1}', { finalUrl: 'https://x.example/fine' }));
  assert.equal(m.sampleLog.length, 1);
});

test('realistic order JSON survives; 40-char hex/base64 tokens do not', () => {
  const m = loadMain();
  const order = {
    order_number: 900000000000888, order_id: '900000000000888', store_receipt_id: '1111-2222-3333-4444',
    packages: [{ order_lines: [{ item: { tcin: '123456789', unit_price: 10.5, description: 'Thing &amp; more' }, quantity: 2 }] }],
    summary: { grand_total: 22.08, total_taxes: 1.08 }, payments: [{ card_number: '************1111', amount: 22.08 }],
    big_digits: '123456789012345678901234567890123456789012', slug: 'a-very-long-hyphenated-product-name-without-digits-at-all',
    snake_case_field_name_that_is_very_long_indeed: 'x', tok: HEX40, other: B64,
  };
  const o = JSON.parse(sampleBody(m, order));
  assert.equal(o.order_number, 900000000000888);
  assert.equal(o.order_id, '900000000000888');
  assert.equal(o.store_receipt_id, '1111-2222-3333-4444');
  assert.equal(o.packages[0].order_lines[0].item.tcin, '123456789');
  assert.equal(o.packages[0].order_lines[0].item.unit_price, 10.5);
  assert.equal(o.summary.grand_total, 22.08);
  assert.equal(o.payments[0].amount, 22.08);
  assert.equal(o.big_digits, '123456789012345678901234567890123456789012');
  assert.equal(o.slug, order.slug);
  assert.equal(o.tok, '[redacted]'); assert.equal(o.other, '[redacted]');
});

test('Grab data path (readerLog) stays raw even with token-like values', () => {
  const m = loadMain();
  const body = JSON.stringify({ n: 'Bearer abc', h: HEX40 });
  m.keep(entry('https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', body));
  assert.equal(m.readerLog[0].body, body);
  assert.ok(!m.scrub(m.readerLog[0]).body.includes(HEX40));
});

test('manifest loads lib/redact.js before content.js and before mainworld.js', () => {
  const man = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const iso = man.content_scripts.find((c) => c.js.includes('content.js'));
  const main = man.content_scripts.find((c) => c.js.includes('mainworld.js'));
  assert.ok(iso.js.indexOf('lib/redact.js') >= 0 && iso.js.indexOf('lib/redact.js') < iso.js.indexOf('content.js'));
  assert.equal(main.world, 'MAIN');
  assert.ok(main.js.indexOf('lib/redact.js') >= 0 && main.js.indexOf('lib/redact.js') < main.js.indexOf('mainworld.js'));
});

test('OG_REDACT API is exposed', () => {
  const ctx = vm.createContext({ URL });
  vm.runInContext(fs.readFileSync(path.join(EXT, 'lib/redact.js'), 'utf8'), ctx);
  for (const k of ['redactValue', 'redactString', 'isSensitiveUrl', 'stripUrl', 'redactBody']) assert.equal(typeof ctx.OG_REDACT[k], 'function', k);
  assert.equal(ctx.OG_REDACT.stripUrl('https://a.example/p?q=1#f'), 'https://a.example/p');
});

// ---------- round 3: URLs/paths survive, more key words, reader final URL ----------
test('URLs, API paths and product names survive the value rule; a token path segment does not', () => {
  const m = loadMain();
  const urls = {
    a: 'https://api.target.com/post_orders/v1/orders/900000000000888/store_receipts/1111-2222-3333-4444',
    b: 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql',
    c: 'https://api.target.com/guest_order_aggregations/v1/order_history?page=2',
    d: 'https://target.scene7.com/is/image/Target/GUEST_0a1b2c3d-4e5f-6789-abcd-ef0123456789',
    e: '/p/some-long-product-name-for-a-thing/-/A-12345678/ref=ab_cd_12345',
    f: '/orders/detail/900000000000888/items/123456789/more/path/segments/here',
    name: 'Organic_Whole_Milk_Gallon_128oz_Brand_Name_Size_Large_2pk',
    name2: 'Kirkland Signature Organic Whole Milk 128oz Pack of Two Gallon Jugs',
  };
  const o = JSON.parse(sampleBody(m, urls));
  assert.deepEqual(o, { ...urls, c: 'https://api.target.com/guest_order_aggregations/v1/order_history' }); // full URLs lose their query
  const tok = `/api/v1/${HEX40}/orders`;
  assert.equal(m.redact({ u: `https://x.example${tok}` }).u, 'https://x.example/api/v1/[redacted]/orders');
  assert.equal(m.redact({ u: `https://x.example/v/${B64}` }).u, 'https://x.example/v/[redacted]');
});

test('extra key words match whole segments; zipCode/promoCode/postcode survive', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, {
    csrf: 'a', xsrfValue: 'b', access_token: 'c', refresh_token: 'c2', accessKey: 'd', authCode: 'f', code_verifier: 'g', challenge: 'h', visitorId: 'i',
    zipCode: '55401', promoCode: 'SAVE5', postcode: '12345', statusCode: 200, countryCode: 'US', accessibility: 'ok', encoded: 'ok',
  }));
  for (const k of ['csrf', 'xsrfValue', 'access_token', 'refresh_token', 'accessKey', 'authCode', 'code_verifier', 'challenge', 'visitorId']) assert.equal(o[k], '[redacted]', k);
  assert.deepEqual([o.zipCode, o.promoCode, o.postcode, o.statusCode, o.countryCode, o.accessibility, o.encoded], ['55401', 'SAVE5', '12345', 200, 'US', 'ok', 'ok']);
});

test('reader log: redirect to a sign-in final URL is dropped; normal same-URL response is kept raw', () => {
  const m = loadMain();
  const url = 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql';
  const body = JSON.stringify({ data: { receipts: [{ transactionBarcode: '20000000000000000000001', total: 33.5 }] } });
  m.keep(entry(url, body, { finalUrl: 'https://signin.costco.com/oauth2/authorize' }));
  m.keep(entry(url, body, { finalUrl: 'https://www.costco.com/auth/login' }));
  assert.equal(m.readerLog.length, 0);
  m.keep(entry(url, body, { finalUrl: url }));
  m.keep(entry(url, body));
  assert.equal(m.readerLog.length, 2);
  assert.equal(m.readerLog[0].body, body);
  assert.equal(m.readerLog[1].body, body);
});

// ---------- round 4: bare `code` kept, joined runs, name fields, URL-valued fields ----------
test('reader fields with code/access survive; explicit auth names are redacted', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, {
    cancel_reason_code: 'CUSTOMER_REQUEST', itemCode: 'A12', product_code: 'P9', accessPoint: 'front', status_code: 200, zipCode: '55401', code: 'abc',
    auth_code: 'x', authorization_code: 'x2', code_verifier: 'y', code_challenge: 'z', authCode: 'w', codeVerifier: 'v',
  }));
  assert.deepEqual([o.cancel_reason_code, o.itemCode, o.product_code, o.accessPoint, o.status_code, o.zipCode, o.code],
    ['CUSTOMER_REQUEST', 'A12', 'P9', 'front', 200, '55401', 'abc']);
  for (const k of ['auth_code', 'authorization_code', 'code_verifier', 'code_challenge', 'authCode', 'codeVerifier']) assert.equal(o[k], '[redacted]', k);
});

test('tokens split by one hyphen or by short underscore parts are redacted (unknown key)', () => {
  const m = loadMain();
  const hy = 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7-cD0fG3hJ6kL9mN2'; // 43 chars, one hyphen
  const us = 'aB3dE6gH9jK2mN5p_Q8sT1vW4yZ7cD0f_G3hJ6kL9mN2pR5s'; // '_' every <=16
  assert.ok(hy.length >= 32 && us.length >= 32);
  const o = JSON.parse(sampleBody(m, { v1: hy, v2: us, v3: `id: ${hy} end` }));
  assert.equal(o.v1, '[redacted]'); assert.equal(o.v2, '[redacted]'); assert.equal(o.v3, 'id: [redacted] end');
});

test('names are kept by FIELD; the same underscore name under an unknown key is redacted', () => {
  const m = loadMain();
  const nm = 'Organic_Whole_Milk_Gallon_128oz_Brand_Name_Size_Large_2pk';
  const o = JSON.parse(sampleBody(m, { name: nm, productName: nm, title: nm, description: nm, itemName: nm, displayName: nm, brand: nm, other: nm, list: [{ name: nm }] }));
  for (const k of ['name', 'productName', 'title', 'description', 'itemName', 'displayName', 'brand']) assert.equal(o[k], nm, k);
  assert.equal(o.list[0].name, nm);
  assert.equal(o.other, '[redacted]');
  // a plain token under a name field is still redacted
  assert.equal(JSON.parse(sampleBody(m, { name: HEX40 })).name, '[redacted]');
});

test('UUIDs, lower-case slugs, receipt numbers survive the joined rule', () => {
  const m = loadMain();
  const v = { id: '0a1b2c3d-4e5f-6789-abcd-ef0123456789', slug: 'a-very-long-hyphenated-product-name-without-digits-2024', rc: '20000000000000000000001' };
  assert.deepEqual(JSON.parse(sampleBody(m, v)), v);
});

test('URL-valued string fields lose query, fragment and userinfo wherever they appear', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, { next: 'https://user:pw@api.target.com/orders/1?key=SECRET&p=2#frag', deep: { list: ['https://x.example/a?b=c'] }, plain: 'see https://x.example/a?b=c text' }));
  assert.equal(o.next, 'https://api.target.com/orders/1');
  assert.equal(o.deep.list[0], 'https://x.example/a');
  assert.equal(o.plain, 'see https://x.example/a?b=c text'); // only whole-string URLs are parsed
});

test('collection stays raw: reader log body unchanged for joined tokens and code fields', () => {
  const m = loadMain();
  const body = JSON.stringify({ x: 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7-cD0fG3hJ6kL9mN2', cancel_reason_code: 'R', n: { auth_code: 'q' } });
  m.keep(entry('https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', body));
  assert.equal(m.readerLog[0].body, body);
});

// ---------- round 5 ----------
test('access/refresh/visitor are no longer key words: business keys survive, token keys still redacted', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, { access_type: 'guest', refreshRate: 30, visitorCount: 4, accessPoint: 'front', refresh: 'x', access: 'y', accessToken: 'a', refresh_token: 'b' }));
  assert.deepEqual([o.access_type, o.refreshRate, o.visitorCount, o.accessPoint, o.refresh, o.access], ['guest', 30, 4, 'front', 'x', 'y']);
  assert.equal(o.accessToken, '[redacted]'); assert.equal(o.refresh_token, '[redacted]');
});

test('dot-split tokens are redacted; decimals, versions, hosts, order numbers survive', () => {
  const m = loadMain();
  const dotted = 'aB3dE6gH9jK2mN5pQ8.sT1vW4yZ7cD0fG3hJ6k.L9mN2pR5s'; // no eyJ prefix
  const o = JSON.parse(sampleBody(m, {
    t: dotted, t2: `id=${dotted};`, price: '12.99', ver: '2026.12.15.1234', host: 'www.example.com', long_host: 'api-gateway.internal.eu-west.example.com',
    order: '900000000000888', amt: 1299.5, mixed_host: 'Cdn1.Images.Example-Store.com',
  }));
  assert.equal(o.t, '[redacted]'); assert.equal(o.t2, '[redacted];'); // '=' is part of the run alphabet
  assert.deepEqual([o.price, o.ver, o.host, o.long_host, o.order, o.amt, o.mixed_host],
    ['12.99', '2026.12.15.1234', 'www.example.com', 'api-gateway.internal.eu-west.example.com', '900000000000888', 1299.5, 'Cdn1.Images.Example-Store.com']);
});

test('relative URL strings lose query and fragment', () => {
  const m = loadMain();
  const o = JSON.parse(sampleBody(m, {
    a: '/p/item-name/-/A-12345?lnk=abc#x', b: 'orders/list?page=2&k=v', c: '/plain/path/A-12345', d: '//cdn.example.com/img/a.png?w=100', e: 'is this ok?', f: '/p/x#frag',
  }));
  assert.equal(o.a, '/p/item-name/-/A-12345');
  assert.equal(o.b, 'orders/list');
  assert.equal(o.c, '/plain/path/A-12345');
  assert.equal(o.d, '//cdn.example.com/img/a.png');
  assert.equal(o.e, 'is this ok?');
  assert.equal(o.f, '/p/x');
});

test('reader log stays raw (round 5)', () => {
  const m = loadMain();
  const body = JSON.stringify({ access_type: 'a', u: '/p/x?y=1#z', t: 'aB3dE6gH9jK2mN5pQ8.sT1vW4yZ7cD0fG3hJ6k.L9mN2pR5s' });
  m.keep(entry('https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql', body));
  assert.equal(m.readerLog[0].body, body);
});

test('reader log: evicted responses are counted', () => {
  const m = loadMain();
  const u = 'https://ecom-api.costco.com/ebusiness/order/v1/orders/graphql';
  for (let i = 0; i < 40; i++) m.keep(entry(u, '{}'));
  assert.equal(m.readerDropped(), 0);
  m.keep(entry(u, '{}'));
  m.keep(entry('https://x.example/data', '{}'));
  assert.equal(m.readerDropped(), 1);
  assert.equal(m.readerLog.length, 40);
});
