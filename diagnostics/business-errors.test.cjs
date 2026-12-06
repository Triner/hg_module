const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  const logs = [];
  const context = vm.createContext({ module: { exports: {} }, host: {
    source: 'hongguo',
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    preserveIntegers: text => text,
    cacheGet: () => null,
    dramaId: id => 'hongguo:' + id,
    log: text => logs.push(text),
  } });
  const run = text => vm.runInContext(text, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  return { context, logs, run };
}

test('official removed response is shown directly without trying the website', () => {
  const { run, logs } = load();
  run(`ensureDevice = () => {};
    currentState = () => ({deviceId:'123',installId:'456'});
    signPlayer = () => ({});
    host.retries = () => 1;
    host.reserve = () => 1;
    host.randomBytes = n => new Uint8Array(n);
    globalThis.fetches = 0;
    host.fetch = () => { fetches++; return {status:200,body:JSON.stringify({code:101001,message:'该剧集已下架',data:{}})}; };
    webChapters = () => { throw new Error('unexpected website fallback'); };`);
  assert.throws(() => run(`detail('7709153171259542553')`), error => {
    assert.equal(error.message, '该剧集已下架，暂时无法查看分集');
    assert.equal(error.upstreamCode, '101001');
    assert.equal(error.businessReason, 'removed');
    return true;
  });
  assert.equal(run('fetches'), 1);
  const entry = JSON.parse(logs.find(text => text.startsWith('hongguo.api.rejected ')).slice('hongguo.api.rejected '.length));
  assert.deepEqual(entry, { scope: 'detail', code: '101001', reason: 'removed' });
});

test('business code alone never classifies a title as removed and website recovery is preserved', () => {
  const { run } = load();
  run(`appDetail = () => { throw appBusinessFailure({code:101001}, 'detail'); };
    webChapters = () => ({title:'A recovered title',chapters:[{id:'chapter-one'}]});`);
  const result = run(`detail('123')`);
  assert.equal(result.drama.title, 'A recovered title');
  assert.equal(result.chapters[0].id, 'chapter-one');
  run(`webChapters = () => { throw new Error('hongguoduanju.com HTTP 404'); };`);
  assert.throws(() => run(`detail('123')`), error => {
    assert.match(error.message, /错误码：101001/);
    assert.doesNotMatch(error.message, /已下架|网页|HTTP 404/);
    return true;
  });
});

test('network failure still tries the website and keeps both diagnostics if that fails', () => {
  const { run, logs } = load();
  run(`appDetail = () => { throw new Error('connection timeout'); };
    webChapters = () => ({title:'A recovered title',chapters:[{id:'chapter-one'}]});`);
  assert.equal(run(`detail('123').chapters.length`), 1);
  run(`webChapters = () => { throw new Error('hongguoduanju.com HTTP 404'); };`);
  assert.throws(() => run(`detail('123')`), /^Error: 暂时无法获取剧集信息，请检查网络或稍后重试$/);
  assert.ok(logs.some(text => text.includes('connection timeout') && text.includes('HTTP 404')));
});

test('recognized login, frequency and permission reasons have clear messages', () => {
  const { context, run } = load();
  for (const [message, reason, expected] of [
    ['登录状态已过期，请重新登录', 'login', /登录/],
    ['用户未登录', 'login', /登录/],
    ['请求过于频繁，请稍后再试', 'rate_limit', /过于频繁，请稍后重试/],
    ['没有访问权限', 'permission', /没有访问.*权限/],
  ]) {
    context.response = { code: 100001, message };
    const error = run(`appBusinessFailure(response, 'detail')`);
    assert.equal(error.businessReason, reason);
    assert.equal(error.directMessage, true);
    assert.match(error.message, expected);
  }
});

test('unrecognized upstream text and negative removed statements are not displayed or misclassified', () => {
  const { context, run, logs } = load();
  for (const message of ['该剧集未下架', '该剧集没有下架',
    '<html>secret-token https://private.example/?token=secret-token</html>']) {
    context.response = { code: 101001, message };
    const error = run(`appBusinessFailure(response, 'detail')`);
    assert.equal(error.directMessage, false);
    assert.equal(error.businessReason, 'unknown');
    assert.match(error.message, /101001/);
    assert.doesNotMatch(error.message, /已下架|secret-token|private\.example|html/);
  }
  assert.ok(logs.every(text => !/secret-token|private\.example|html/.test(text)));
});

test('Code and BaseResp preserve error identity and short known reason messages', () => {
  const { run } = load();
  assert.equal(run(`appBusinessFailure({Code:101001,msg:'该作品已下架，请稍后再试'}, 'detail').businessReason`), 'removed');
  const error = run(`appBusinessFailure({BaseResp:{StatusCode:101001,StatusMessage:'该剧集已下架'}}, 'detail')`);
  assert.equal(error.businessReason, 'removed');
  assert.equal(error.upstreamCode, '101001');
});

test('removed playback model retains its reason through the player without technical prefixes', () => {
  const { run } = load();
  run(`sdkAppMedia = () => sdkExtractModel({code:101001,message:'该剧集已下架'}, '1234', true);
    appMedia = webMedia = () => { throw new Error('unexpected retry'); };`);
  assert.throws(() => run(`resolveVideoMedia({dramaId:'hongguo:123',chapter:{videoUrl:'hongguo-cenc://1234'}})`), error => {
    assert.equal(error.message, '该内容已下架，暂时无法播放');
    assert.equal(error.sdkRouteNoRetry, true);
    assert.doesNotMatch(error.message, /SDK|接口|网页|404/);
    return true;
  });
});

test('temporary session failure still clears the SDK session as before', () => {
  const { run } = load();
  assert.throws(() => run(`sdkExtractModel({code:100103}, '1234', true)`), error => {
    assert.equal(error.sdkSessionExpired, true);
    assert.equal(error.sdkRouteNoRetry, false);
    assert.equal(error.directMessage, false);
    assert.match(error.message, /100103/);
    return true;
  });
});
