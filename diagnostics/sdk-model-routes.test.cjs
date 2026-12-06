const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  let now = 1800000000000;
  const entries = new Map();
  const logs = [];
  class TestDate extends Date { static now() { return now; } }
  const host = {
    source: 'hongguo',
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    base64Decode: text => new Uint8Array(Buffer.from(text, 'base64')),
    utf8Encode: text => new Uint8Array(Buffer.from(text)),
    utf8Decode: bytes => Buffer.from(bytes).toString('utf8'),
    preserveIntegers: text => text,
    cacheGet(key) {
      const item = entries.get(key);
      if (!item || item.expires <= now) return null;
      return item.value;
    },
    cacheSet(key, value, ttl) { entries.set(key, { value, expires: value === null ? 0 : ttl ? now + ttl : Infinity }); },
    reserve: () => 1,
    parseUrl(text) { const url = new URL(text); return { hostname: url.hostname, path: url.pathname }; },
    log: text => logs.push(text),
  };
  const context = vm.createContext({ host, module: { exports: {} }, Date: TestDate });
  const run = text => vm.runInContext(text, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  run(`globalThis.calls = []; globalThis.session = {}; globalThis.profile = {device_id:'123'};`);
  return { context, host, run, logs, advance: milliseconds => { now += milliseconds; } };
}

test('empty primary response switches to a batch route and reuses it until the five-minute cache expires', () => {
  const { run, advance } = load();
  run(`sdkRequest = (session, profile, sdk, payload, route) => {
    calls.push({id:route.id, payload});
    if (route.id === 'sinfonline-single') throw failure('HTTP 200 empty', {sdkSessionExpired:true});
    return {url:'https://media.example/video.mp4'};
  }; sdkPlaybackMedia(session, profile, '100'); sdkPlaybackMedia(session, profile, '200');`);
  assert.deepEqual(Array.from(run('calls.map(call => call.id)')), ['sinfonline-single', 'sinfonline-multi', 'sinfonline-multi']);
  assert.equal(run('calls[1].payload.mixed_video_id_map["1004"][0]'), '100');
  assert.equal(run('calls[2].payload.mixed_video_id_map["1004"][0]'), '200');
  advance(5 * 60 * 1000 + 1);
  run(`sdkPlaybackMedia(session, profile, '300')`);
  assert.equal(run('calls[3].id'), 'sinfonline-single');
});

test('a cached route failure returns to another endpoint and clears the failed preference', () => {
  const { run } = load();
  run(`cacheWrite('sdk-model-route:123', 'reading-multi', sdkModelRouteTTL);
    sdkRequest = (session, profile, sdk, payload, route) => {
      calls.push(route.id);
      if (route.id === 'reading-multi') throw new Error('HTTP 502');
      return {url:'https://media.example/video.mp4'};
    };
    sdkPlaybackMedia(session, profile, '100'); sdkPlaybackMedia(session, profile, '200');`);
  assert.deepEqual(Array.from(run('calls')), ['reading-multi', 'sinfonline-single', 'sinfonline-single']);
});

test('batch responses select only the requested episode across all supported layouts', () => {
  const { context, run } = load();
  const entry = { video_model: { video_id: 'internal-target', video_list: [{}] } };
  for (const data of [{ '100': entry }, { '1004': { '100': entry } }, { video_model_data: { '100': entry } }]) {
    context.response = { code: 0, data };
    assert.equal(run(`sdkExtractModel(response, '100', false).video_id`), 'internal-target');
    assert.throws(() => run(`sdkExtractModel(response, '200', false)`), /未返回所请求分集/);
  }
  entry.video_model = Buffer.from(JSON.stringify({ video_id: 'base64-target' })).toString('base64');
  context.response = { code: 0, data: { '100': entry } };
  assert.equal(run(`sdkExtractModel(response, '100', false).video_id`), 'base64-target');
});

test('HTTP permission and rate-limit responses stop endpoint retries', () => {
  const { run, host } = load();
  run(`signPlaybackV5 = base => ({url:base,headers:{}}); sdkContext = () => ({});`);
  for (const status of [401, 403, 429, 451]) {
    let count = 0;
    host.fetch = () => { count++; return { status, body: '', headers: {} }; };
    assert.throws(() => run(`sdkPlaybackMedia(session, profile, '100')`), error => {
      assert.equal(error.sdkRouteNoRetry, true);
      return true;
    });
    assert.equal(count, 1);
  }
});

test('business rejection stops retries while exhausted transient errors retain every endpoint', () => {
  const { context, run } = load();
  context.response = { code: 101000, data: {} };
  assert.throws(() => run(`sdkExtractModel(response, '100', true)`), error => error.sdkRouteNoRetry === true);
  run(`sdkRequest = (session, profile, sdk, payload, route) => {
    calls.push(route.id); throw failure('transient-empty', {sdkSessionExpired:true});
  };`);
  assert.throws(() => run(`sdkPlaybackMedia(session, profile, '100')`), error => {
    assert.equal(error.sdkSessionExpired, true);
    for (const id of ['sinfonline-single', 'sinfonline-multi', 'reading-multi', 'reading-single', 'normal-multi']) {
      assert.ok(error.message.includes(id));
    }
    return true;
  });
  assert.equal(run('calls.length'), 5);
});

test('the total route deadline prevents more requests after the time budget is spent', () => {
  const { context, run, advance } = load();
  context.spend = () => advance(11000);
  run(`sdkRequest = (session, profile, sdk, payload, route) => {
    calls.push(route.id); spend(); throw new Error('timeout');
  };`);
  assert.throws(() => run(`sdkPlaybackMedia(session, profile, '100')`), /播放接口均未成功/);
  assert.equal(run('calls.length'), 2);
});
