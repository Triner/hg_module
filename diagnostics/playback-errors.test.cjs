const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  const logs = [];
  const context = vm.createContext({
    module: { exports: {} },
    host: {
      source: 'hongguo',
      hexDecode: (text) => new Uint8Array(Buffer.from(text, 'hex')),
      log: (text) => logs.push(text),
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'), context);
  return { context, logs, run: (script) => vm.runInContext(script, context) };
}

test('playback response logs identify the request without query parameters or payload', () => {
  const { run, logs } = load();
  run(`logPlaybackResponse('GET', paths.videoTab, {video_id:'123', token:'secret-token'},
    {password:'secret-password'}, false, 0,
    {status:200, body:'', headers:{'x-Tt-Logid':['request-123']}})`);
  assert.equal(logs.length, 1);
  const entry = JSON.parse(logs[0].slice('hongguo.playback.response '.length));
  assert.equal(entry.videoId, '123');
  assert.equal(entry.httpStatus, 200);
  assert.equal(entry.bodyLength, 0);
  assert.equal(entry.requestId, 'request-123');
  assert.doesNotMatch(logs[0], /secret-token|secret-password/);
  run(`logPlaybackResponse('POST', paths.videoDetail, null, null, false, 0,
    {status:200, body:'ok', headers:{}})`);
  assert.equal(logs.length, 1);
});

test('fallback failure retains all three endpoint errors', () => {
  const { run } = load();
  run(`appRequest = (method, path) => {
    throw failure(path === paths.videoModelLegacy ? 'legacy-empty' : path === paths.videoModel ? 'player-empty' : 'tab-empty',
      {emptyResponse:true});
  }`);
  assert.throws(() => run(`fetchAppMedia('123', false)`), (error) => {
    assert.match(error.message, /video_tab\/multi_video_model\/v1\/：tab-empty/);
    assert.match(error.message, /multi_video_model\/player\/v1：player-empty/);
    assert.match(error.message, /multi_video_model\/v1\/：legacy-empty/);
    assert.equal(error.emptyResponse, true);
    return true;
  });
});

test('successful tab response returns media without calling fallback endpoints', () => {
  const { run } = load();
  run(`globalThis.requests = [];
    appRequest = (method, path) => {
      requests.push(path);
      if (path !== paths.videoTab) throw new Error('unexpected fallback');
      return {data:{video_model_data:{'123':{video_model:{video_list:[{}]}}}}};
    };
    selectAppMedia = () => ({url:'https://media.example/video.mp4'});`);
  const media = run(`fetchAppMedia('123', false)`);
  assert.equal(media.url, 'https://media.example/video.mp4');
  assert.equal(run('requests.length'), 1);
});

test('combined error distinguishes app failure from the website fallback 404', () => {
  const { run, logs } = load();
  run(`sdkAppMedia = () => { throw failure('binary transport unavailable', {sdkUnavailable:true}); };
    appMedia = () => { throw new Error('HTTP 200 empty response'); };
    webMedia = () => { throw new Error('hongguoduanju.com HTTP 404'); };`);
  assert.throws(() => run(`resolveVideoMedia({dramaId:'hongguo:7708645410700528665',
    chapter:{videoUrl:'hongguo-cenc://7708645421236620313'}})`), (error) => {
    assert.match(error.message, /App 取流失败：/);
    assert.match(error.message, /HTTP 200 empty response/);
    assert.match(error.message, /网页备用取流失败：hongguoduanju.com HTTP 404/);
    return true;
  });
  assert.ok(logs.some((text) => text.startsWith('hongguo.playback.failed ') && text.includes('7708645421236620313')));
});

test('SDK failure on a supported core stays visible without retrying the legacy endpoints', () => {
  const { run } = load();
  run(`sdkAppMedia = () => { throw new Error('SDK token rejected'); };
    appMedia = () => { throw new Error('unexpected legacy call'); };`);
  assert.throws(() => run(`resolveVideoMedia({dramaId:'hongguo:7708645410700528665',
    chapter:{videoUrl:'hongguo-cenc://7708645421236620313'}})`), /SDK token rejected/);
});

test('SDK bootstrap finishes the pending exchange and reuses the ready session', () => {
  const { run } = load();
  run(`const cache = new Map();
    host.cacheGet = key => cache.has(key) ? cache.get(key) : null;
    host.cacheSet = (key, value) => value === null ? cache.delete(key) : cache.set(key, value);
    host.exclusive = fn => fn();
    host.randomBytes = n => new Uint8Array(n);
    host.base64Encode = () => 'synthetic-nonce';
    ensureDevice = () => {};
    readState = () => ({deviceId:'123',installId:'456',sdkCdid:'synthetic-cdid'});
    globalThis.calls = [];
    sdkRequest = (session, profile, sdk, payload) => {
      calls.push({sdk, token: session.token, videoId: payload && payload.video_id});
      return sdk ? {token:'synthetic-token',status: session.token ? 200 : 202} : {url:'https://media.example/video.mp4'};
    };`);
  run(`sdkNativeAppMedia('1234'); sdkNativeAppMedia('5678');`);
  assert.equal(run('calls.length'), 4);
  assert.equal(run('calls.filter(call => call.sdk).length'), 2);
  assert.equal(run('calls[2].videoId'), '1234');
  assert.equal(run('calls[3].videoId'), '5678');
  assert.equal(run('calls[3].token'), 'synthetic-token');
});
