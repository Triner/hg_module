const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  const entries = new Map();
  const logs = [];
  const host = {
    source: 'hongguo',
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    hexEncode: bytes => Buffer.from(bytes).toString('hex'),
    base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    utf8Encode: text => new Uint8Array(Buffer.from(text)),
    md5: value => new Uint8Array(crypto.createHash('md5').update(typeof value === 'string' ? value : Buffer.from(value)).digest()),
    randomBytes: size => Uint8Array.from({ length: size }, (_, index) => index % 4 + 1),
    cacheGet: key => entries.has(key) ? entries.get(key) : null,
    cacheSet: (key, value) => value === null ? entries.delete(key) : entries.set(key, value),
    exclusive: operation => operation(),
    log: text => logs.push(text),
  };
  const context = vm.createContext({ host, module: { exports: {} } });
  const run = script => vm.runInContext(script, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  return { context, run, entries, logs };
}

const vectors = [
  ['06078d2411db658b3c62dd3b6a0e4043798ebd9adc234e9ccc69bf9ce4f75876', 'd647753df120074bbade1b30e0eff743905da8d0',
    '472e7d91884f77511405ea7c49e7c6ed05e00e24c1fcfa27593fb8b4f6010d90', 'eca3bedef5fc779494992f21f7c299e823a6998a7a236731edba654b7c0907dc'],
  ['2a59e917cec9d4789c901cbdae4071713102242f95dd36bef5d2dbd25a03a10e', '6c00925d02fe6add1840010b979d161f916a5c2f',
    'b590aa5e7a0d2358cf8ae8efdd12c32ce9db4513e1b86eb45db55efd6114e580', 'cae49fcb837b55a2ea0a7715169cd3f7c7d91dc2da41e9e881b176150831ba96'],
  ['448e330bb934384ab684bccfa0063384f86f13e366bca3c5e0ec18343626e459', '336c7326961c085c0b09ec6c1fe65e7b12ee21bd',
    '269a6d60eece7ad43e275ea76daf109114e8cc7a26e84601b7c5e132e7c55829', '3ba5e7deadf26481839d9c26016e4e8542e798286768014dd4745af630c9c74d'],
  ['3585650d1fb6117c770b8fd85d1b43dc4a081e1252018eb3856a46c3e3bf0c05', '5af5952aa7ddb1439a7768aa433883460ad22349',
    '13c44cce85c5680c1b33a0223776237c7e9b9a55ed4ad90d1d46e6f07ad9a76c', '690116fd0bfd49f44ad8b107dc5a9a96d14cbdb4b2a2dd4ab14ce1e6b078dff2'],
];

test('public F13 matches independent synthetic vectors and keeps the native checksum separate', () => {
  const { context, run } = load();
  for (const [variant, vector] of vectors.entries()) {
    context.query = new Uint8Array(Buffer.from(vector[0], 'hex'));
    context.body = new Uint8Array(Buffer.from('6f42c1b3d7b550f24ef680b1b4d53b7c', 'hex'));
    context.timestamp = 1800000000 + variant;
    const actual = Buffer.from(run('playbackV5Hash(query, body, timestamp, true)'));
    const native = Buffer.from(run('playbackV5Hash(query, body, timestamp)'));
    assert.equal(actual.toString('hex'), vector[1]);
    assert.deepEqual(actual.subarray(0, 16), native.subarray(0, 16));
    assert.notDeepEqual(actual.subarray(16), native.subarray(16));
    assert.equal(native[16] & 0x24, 0x24);
  }
});

test('short and long V5 carriers match independent vectors for every timestamp variant', () => {
  const { context, run } = load();
  for (const [variant, vector] of vectors.entries()) {
    context.timestamp = 1800000000 + variant;
    for (const size of [160, 320]) {
      context.input = Uint8Array.from({ length: size }, (_, index) => (index * 37 + 11) & 255);
      const actual = run(`playbackV5Carrier(host.md5(playbackV5SignKey.slice(0,16)),
        host.md5(playbackV5SignKey.slice(16)), input, timestamp)`);
      assert.equal(crypto.createHash('sha256').update(actual).digest('hex'), vector[size === 160 ? 2 : 3]);
    }
  }
  assert.throws(() => run(`playbackV5Carrier(new Uint8Array(16), new Uint8Array(16), new Uint8Array(31), 0)`), /at least 32/);
});

test('public Gorgon binds the body, query and SDK frame to the independent header vector', () => {
  const { run } = load();
  assert.equal(run(`playbackV5Gorgon('synthetic-query=one&two=2', host.md5('synthetic-body'), 1800000000)`),
    '840401024001083e57139a767ffb7d5890f0584e3702673acf17');
});

test('minimal Medusa packet matches an independent synthetic-identity envelope', () => {
  const { run } = load();
  const actual = run(`playbackV5Medusa(sm3(host.utf8Encode('device_id=1234567890123456789&version_name=7.4.5.32&os_version=16&device_type=25053RT47C&channel=update_64&_rticket=1800000000000')),
    host.hexDecode('edba8a085efee29b68187fb36d60db56190855c5'), 1800000000,
    {device_id:'1234567890123456789',version_name:'7.4.5.32',os_version:'16',device_type:'25053RT47C',device_brand:'Redmi'}, 1800000000000,
    {publicProfile:true,flags:new Uint8Array(8),counters:playbackV5Proto([[1,3],[2,694367],[3,694367],[5,694367]])})`);
  assert.equal(actual, 'BdJJay2ZBqFJp0QoP2fnRyK/hT0BAgABsMpBEgMEgG0JmH0D9ucoPBE0dJGGWXWacMwndeqDv5TIEoMz0fdmN5/nI3rNzW30UKtAOVBFi0oB2OamSYfLph3rcnI7wA3QB/epMVECiof7Pb4Mx5rL02MJwBMzcZdGZoxfm9sP8b0MGNqZh2uD9GkeK/HOFuCc1S7vHlHGsYTQH9NIX/TN+ATFVh69rNhkyd2Vxd5CkTzZeh6T77Iw5tHC6u3ZjAZrOrj/9+f4f/3mAwQ=');
});

test('public signing emits all six headers and signs the exact transmitted body', () => {
  const { run } = load();
  const signed = run(`signPlaybackV5('https://example.test/model', {
    device_id:'1234567890123456789', version_name:'7.4.5.32', os_version:'16',
    device_type:'25053RT47C', channel:'update_64', device_brand:'Redmi'
  }, host.utf8Encode('synthetic-body'), 1800000000000,
  {publicProfile:true, flags:new Uint8Array(8), counters:playbackV5Proto([[1,1],[2,694367],[3,694367],[5,694367]])})`);
  for (const name of ['X-Khronos', 'X-Argus', 'X-Ladon', 'X-Gorgon', 'X-Helios', 'X-Medusa']) {
    assert.ok(signed.headers[name]);
  }
  assert.equal(Buffer.from(signed.headers['X-Argus'], 'base64').readUInt32LE(), 1800000000);
  assert.equal(Buffer.from(signed.headers['X-Ladon'], 'base64').readUInt32BE(), 1800000000);
  assert.equal(signed.headers['X-SS-STUB'], '6F42C1B3D7B550F24EF680B1B4D53B7C');
  assert.equal(signed.headers['X-Gorgon'].slice(8, 12), '4001');
});

test('native SDK context uses clean zero flags for playback while keeping flag 2 for SDI token bootstrap', () => {
  const { run } = load();
  const playbackFlags = Array.from(run(`sdkContext({nonce:'n',started:1,sequence:0,token:'tok'}, {device_id:'123',os_version:'16',device_type:'25053RT47C',device_brand:'Redmi',version_name:'7.4.5.32'}, 1800000000000, false).flags`));
  const tokenFlags = Array.from(run(`sdkContext({nonce:'n',started:1,sequence:0,token:''}, {device_id:'123',os_version:'16',device_type:'25053RT47C',device_brand:'Redmi',version_name:'7.4.5.32'}, 1800000000000, true).flags`));
  assert.deepEqual(playbackFlags, [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(tokenFlags, [2, 0, 0, 0, 0, 0, 0, 0]);
});

test('public requests reuse their own session without the SDK token bootstrap', () => {
  const { run } = load();
  run(`ensureDevice = () => {};
    readState = () => ({deviceId:'123',installId:'456',sdkCdid:'synthetic-cdid'});
    globalThis.calls = [];
    sdkRequest = (session, profile, sdk, payload) => {
      calls.push({sdk, publicProfile:session.publicProfile, sequence:++session.sequence, videoId:payload.video_id});
      return {url:'https://media.example/video.mp4'};
    };
    sdkPublicAppMedia('100'); sdkPublicAppMedia('200');`);
  assert.equal(run('calls.length'), 2);
  assert.equal(run('calls.every(call => call.publicProfile && !call.sdk)'), true);
  assert.deepEqual(Array.from(run('calls.map(call => call.sequence)')), [1, 2]);
});

test('native SDK session is primary, refreshes an expired cached session once, and falls back to public profile only on failure', () => {
  const { run, logs } = load();
  run(`ensureDevice = () => {};
    readState = () => ({deviceId:'123',installId:'456',sdkCdid:'synthetic-cdid'});
    globalThis.tokenBoots = 0;
    globalThis.publicCalls = 0;
    sdkPublicAppMedia = () => { publicCalls++; return {url:'https://media.example/public.mp4'}; };
    sdkRequest = (session, profile, sdk, payload) => {
      if (sdk) { tokenBoots++; return {status:200, token:'tok-' + tokenBoots}; }
      const vid = payload.video_id || payload.mixed_video_id_map['1004'][0];
      if (vid === '200' && session.token === 'tok-1') throw failure('stale-token-empty', {sdkSessionExpired:true});
      return {url:'https://media.example/' + session.token + '.mp4'};
    };`);
  assert.equal(run(`sdkAppMedia('100').url`), 'https://media.example/tok-1.mp4');
  assert.equal(run(`sdkAppMedia('200').url`), 'https://media.example/tok-2.mp4');
  assert.equal(run('tokenBoots'), 2);
  assert.equal(run('publicCalls'), 0);
  assert.ok(logs.includes('hongguo.sdk.session.refresh'));
});

test('two 202 responses use the latest session for playback and cache it only after a route succeeds', () => {
  const { run, logs } = load();
  run(`ensureDevice = () => {};
    readState = () => ({deviceId:'123',installId:'456',sdkCdid:'synthetic-cdid'});
    globalThis.boots = 0;
    globalThis.calls = [];
    sdkRequest = (session, profile, sdk, payload, route) => {
      if (sdk) return {status:202, token:'pending-' + (++boots)};
      calls.push([session.token, route.id, !!cacheRead('sdk-session:123')].join(':'));
      if (route.single) throw failure('empty', {sdkSessionExpired:true});
      return {url:'https://media.example/video.mp4'};
    };`);
  assert.equal(run(`sdkAppMedia('100').url`), 'https://media.example/video.mp4');
  assert.equal(run(`sdkAppMedia('200').url`), 'https://media.example/video.mp4');
  assert.equal(run('boots'), 2);
  assert.deepEqual(Array.from(run('calls')), [
    'pending-2:sinfonline-single:false', 'pending-2:sinfonline-multi:false', 'pending-2:sinfonline-multi:true',
  ]);
  assert.ok(!logs.some(text => text.includes('pending-2') || text.includes('profile.fallback')));
});

test('an unconfirmed 202 session is never cached or treated as a rejected device', () => {
  const { run, entries, logs } = load();
  run(`ensureDevice = () => {};
    readState = () => ({deviceId:'123',installId:'456',sdkCdid:'synthetic-cdid'});
    sdkRequest = () => ({status:202,token:'pending'});
    sdkPlaybackMedia = () => { throw failure('empty', {sdkSessionExpired:true}); };`);
  assert.throws(() => run(`sdkAppMedia('100')`), /empty/);
  assert.equal(entries.has('sdk-session:123'), false);
  assert.ok(!logs.includes('hongguo.sdk.device.rotate'));

  run(`sdkPlaybackMedia = () => { throw failure('denied', {sdkRouteNoRetry:true}); };
    sdkPublicAppMedia = () => { throw new Error('unexpected fallback'); };`);
  assert.throws(() => run(`sdkAppMedia('200')`), /denied/);
  assert.equal(entries.has('sdk-session:123'), false);
});

test('transient native failure falls back to public profile, preserves sdkUnavailable, and explicit refusals stop immediately', () => {
  const { run } = load();
  run(`globalThis.publicCalls = 0;
    sdkNativeAppMedia = () => {throw new Error('transient-sdk');};
    sdkPublicAppMedia = () => {publicCalls++;return {url:'https://media.example/video.mp4'};};`);
  assert.equal(run(`sdkAppMedia('100').url`), 'https://media.example/video.mp4');
  for (const flag of ['directMessage', 'sdkRouteNoRetry', 'backoff', 'loginRequired']) {
    run(`sdkNativeAppMedia = () => {throw failure('stop', {${flag}:true});};`);
    assert.throws(() => run(`sdkAppMedia('100')`), /stop/);
  }
  assert.equal(run('publicCalls'), 1);

  run(`sdkNativeAppMedia = () => {throw failure('no-binary', {sdkUnavailable:true});};
    sdkPublicAppMedia = () => {throw failure('empty-public', {sdkSessionExpired:true});};`);
  assert.throws(() => run(`sdkAppMedia('100')`), error => {
    assert.equal(error.sdkUnavailable, true);
    assert.equal(error.sdkSessionExpired, false);
    return true;
  });
});

test('public endpoint preferences cannot overwrite native SDK endpoint preferences', () => {
  const { run } = load();
  run(`globalThis.routes = [];
    cacheWrite('sdk-model-route:123', 'reading-single', sdkModelRouteTTL);
    sdkRequest = (session, profile, sdk, payload, route) => {
      routes.push(route.id);return {url:'https://media.example/video.mp4'};
    };
    sdkPlaybackMedia({publicProfile:true}, {device_id:'123'}, '100');
    sdkPlaybackMedia({}, {device_id:'123'}, '200');`);
  assert.deepEqual(Array.from(run('routes')), ['sinfonline-single', 'reading-single']);
});

test('both profiles returning empty responses rotate the primary device, sync sdkCdid, and recover', () => {
  const { run, logs } = load();
  run(`const state = {version:1,deviceId:'111',installId:'222',registered:true,sdkCdid:'old-cdid'};
    writeState(state);
    globalThis.seenDevices = [];
    globalThis.seenCdids = [];
    globalThis.registerCalls = 0;
    registerDevice = () => {
      registerCalls++;
      return {deviceId:'333',installId:'444',cdid:'registered-cdid'};
    };
    sdkPlaybackMedia = (session, profile) => {
      seenDevices.push(profile.device_id + ':' + (session.publicProfile ? 'public' : 'sdk'));
      seenCdids.push(profile.cdid);
      if (profile.device_id === '111') {
        throw failure('HTTP 200 empty', {sdkSessionExpired:true});
      }
      return {url:'https://media.example/recovered.mp4'};
    };
    sdkRequest = () => ({status:200,token:'tok'});`);
  assert.equal(run(`sdkAppMedia('100').url`), 'https://media.example/recovered.mp4');
  assert.equal(run('registerCalls'), 1);
  assert.deepEqual(Array.from(run('seenDevices')), ['111:sdk', '111:public', '333:sdk']);
  assert.equal(run('seenCdids[0]'), 'old-cdid');
  assert.equal(run('seenCdids[2]'), 'registered-cdid');
  assert.equal(run('readState().deviceId'), '333');
  assert.equal(run('readState().installId'), '444');
  assert.equal(run('readState().sdkCdid'), 'registered-cdid');
  assert.ok(logs.includes('hongguo.sdk.device.rotate'));

  run(`host.cacheSet('state', null, 0);
    restoreCatalogState({version:1,deviceId:'333',installId:'444',registered:true,sdkCdid:'registered-cdid',feeds:{}});`);
  assert.equal(run('readState().sdkCdid'), 'registered-cdid');
});

test('device rotation retries up to two fresh devices before pausing and skips non-empty failures', () => {
  const { run, entries } = load();
  run(`writeState({version:1,deviceId:'111',installId:'222',registered:true,sdkCdid:'old-cdid'});
    globalThis.registerCalls = 0;
    registerDevice = () => {
      registerCalls++;
      return {deviceId:String(300 + registerCalls),installId:String(400 + registerCalls),cdid:'cdid-' + registerCalls};
    };
    sdkPublicAppMedia = () => {throw failure('timeout', {});};
    sdkNativeAppMedia = () => {throw failure('timeout', {});};`);
  assert.throws(() => run(`sdkAppMedia('100')`), /timeout/);
  assert.equal(run('registerCalls'), 0);

  run(`sdkPublicAppMedia = () => {throw failure('empty-public', {sdkSessionExpired:true});};
    sdkNativeAppMedia = () => {throw failure('empty-sdk', {sdkSessionExpired:true});};`);
  assert.throws(() => run(`sdkAppMedia('100')`), /empty-sdk/);
  assert.equal(run('registerCalls'), 2);
  assert.equal(entries.has('sdk-device-rotate-pause'), true);
  assert.throws(() => run(`sdkAppMedia('100')`), /empty-sdk/);
  assert.equal(run('registerCalls'), 2);
});

test('concurrent failure on an already rotated device reuses the fresh device without double registration', () => {
  const { run } = load();
  run(`writeState({version:1,deviceId:'111',installId:'222',registered:true,sdkCdid:'old-cdid'});
    globalThis.registerCalls = 0;
    registerDevice = () => {
      registerCalls++;
      return {deviceId:'999',installId:'888'};
    };
    let attempt = 0;
    sdkNativeAppMedia = () => {
      attempt++;
      if (attempt === 1) {
        // Simulate another concurrent request finishing device rotation while this attempt failed on 111.
        writeState({version:1,deviceId:'333',installId:'444',registered:true,sdkCdid:'fresh-cdid'});
        throw failure('empty-sdk', {sdkSessionExpired:true});
      }
      return {url:'https://media.example/' + readState().deviceId + '.mp4'};
    };
    sdkPublicAppMedia = () => {throw failure('empty-public', {sdkSessionExpired:true});};`);
  assert.equal(run(`sdkAppMedia('100').url`), 'https://media.example/333.mp4');
  assert.equal(run('registerCalls'), 0);
});
