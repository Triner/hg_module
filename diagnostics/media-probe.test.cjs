const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  let now = 1800000000000;
  class TestDate extends Date { static now() { return now; } }
  const calls = [];
  const logs = [];
  const host = {
    source: 'hongguo',
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    parseUrl(text) {
      const url = new URL(text);
      return { scheme: url.protocol.slice(0, -1), hostname: url.hostname, port: url.port,
        path: url.pathname, userInfo: !!(url.username || url.password) };
    },
    fetch(request) {
      calls.push(request);
      return { status: 206, body: '\x00\x00\x04\x00ftypisom' };
    },
    log: text => logs.push(text),
  };
  const context = vm.createContext({ host, Date: TestDate, module: { exports: {} } });
  const run = script => vm.runInContext(script, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  const primary = { url: 'https://v5-bd-daily-reading-video.qznovelvod.com/primary?token=synthetic-secret',
    quality: 1080, referer: 'https://novel.snssdk.com/', durationMs: 45000, cencKey: 'synthetic-media-key' };
  const backup = { ...primary, url: 'https://v26-reading-video.qznovelvod.com/backup?token=synthetic-secret' };
  const lower = { ...primary, url: 'https://v26-reading-video.qznovelvod.com/720p', quality: 720 };
  context.media = { ...primary, variants: [primary, backup, lower] };
  return { context, run, host, calls, logs, primary, backup, lower, advance: milliseconds => { now += milliseconds; } };
}

test('a healthy primary needs one bounded range request and retains quality and media keys', () => {
  const { run, calls, primary } = load();
  const actual = run('prepareVideoMedia(media)');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Range, 'bytes=0-1023');
  assert.equal(calls[0].timeoutMs, 1200);
  assert.equal(calls[0].limit, 64 * 1024);
  assert.equal(calls[0].anyStatus, true);
  assert.equal(actual.url, primary.url);
  assert.equal(actual.quality, 1080);
  assert.equal(actual.cencKey, primary.cencKey);
  assert.equal(actual.durationMs, 45000);
  assert.equal(actual.variants.length, 3);
});

test('403 on the selected CDN switches to the same-quality backup without exposing private URLs', () => {
  const { run, host, calls, logs, primary, backup } = load();
  host.fetch = request => {
    calls.push(request);
    return request.url === primary.url ? { status: 403, body: '<html>Forbidden</html>' }
      : { status: 206, body: '\x00\x00\x04\x00ftypisom' };
  };
  const actual = run('prepareVideoMedia(media)');
  assert.equal(actual.url, backup.url);
  assert.equal(actual.quality, 1080);
  assert.equal(actual.cencKey, backup.cencKey);
  assert.equal(calls.length, 2);
  assert.equal(actual.variants.some(option => option.url === primary.url), false);
  assert.ok(logs.some(line => line.includes('"status":403') && line.includes('"result":"rejected"')));
  assert.ok(logs.every(line => !/synthetic-secret|synthetic-media-key|\?token=/.test(line)));
});

test('timeouts try a backup and unverified higher-quality routes cannot be sorted back ahead of it', () => {
  const { context, run, host, calls, advance, primary, backup } = load();
  context.media.variants[1].quality = 720;
  host.fetch = request => {
    calls.push(request);
    if (request.url === primary.url) {
      advance(request.timeoutMs);
      throw new Error('connection timeout');
    }
    return { status: 206, body: '\x00\x00\x04\x00ftypisom' };
  };
  const actual = run('prepareVideoMedia(media)');
  assert.equal(actual.url, backup.url);
  assert.equal(actual.quality, 720);
  assert.equal(actual.variants[0].url, backup.url);
  assert.ok(actual.variants.every(option => option.quality <= 720));
  assert.ok(calls.every(request => request.timeoutMs <= 1200));
});

test('all explicit CDN refusals retain the real HTTP reason without retrying playback APIs', () => {
  const { run, host, calls } = load();
  host.fetch = request => { calls.push(request); return { status: 403, body: 'Forbidden' }; };
  run(`sdkAppMedia = () => media; appMedia = webMedia = () => { throw new Error('unexpected fallback'); };`);
  assert.throws(() => run(`resolveVideoMedia({dramaId:'hongguo:123',chapter:{videoUrl:'hongguo-cenc://456'}})`), error => {
    assert.equal(error.directMessage, true);
    assert.match(error.message, /视频地址暂时无法读取（HTTP 403）/);
    assert.doesNotMatch(error.message, /SDK|unexpected/);
    return true;
  });
  assert.equal(calls.length, 3);
});

test('three-second total budget prevents additional probes and leaves unknown routes available', () => {
  const { run, host, calls, advance } = load();
  host.fetch = request => {
    calls.push(request);
    advance(request.timeoutMs);
    throw new Error('timeout');
  };
  const actual = run('prepareVideoMedia(media)');
  assert.deepEqual(calls.map(request => request.timeoutMs), [1200, 1200, 600]);
  assert.equal(actual.variants.length, 3);
});

test('ignored ranges and unsupported responses do not falsely reject media the player may support', () => {
  const { run, host, primary } = load();
  host.fetch = () => { throw Object.assign(new Error('range ignored'), { oversized: true }); };
  assert.equal(run('prepareVideoMedia(media).url'), primary.url);
  host.fetch = () => ({ status: 206, body: 'unknown-binary-prefix' });
  assert.equal(run('prepareVideoMedia(media).url'), primary.url);
  host.fetch = () => ({ status: 416, body: 'Range not supported' });
  assert.equal(run('prepareVideoMedia(media).url'), primary.url);
});

test('HTML rejection pages with HTTP 200 are skipped while playlist prefixes remain valid', () => {
  const { run, host, calls, primary, backup } = load();
  host.fetch = request => {
    calls.push(request);
    return request.url === primary.url ? { status: 200, body: '<!DOCTYPE html><html>Denied</html>' }
      : { status: 206, body: '#EXTM3U\n#EXT-X-VERSION:3' };
  };
  assert.equal(run('prepareVideoMedia(media).url'), backup.url);
});

test('CDN backoff skips the address but does not suppress a backup on another host', () => {
  const { run, host, primary, backup } = load();
  host.fetch = request => {
    if (request.url === primary.url) throw Object.assign(new Error('backoff'), { backoff: true });
    return { status: 206, body: '\x00\x00\x04\x00ftypisom' };
  };
  assert.equal(run('prepareVideoMedia(media).url'), backup.url);
});

test('only allowlisted HTTPS CDN origins are probed and other media addresses remain unchanged', () => {
  const { context, run, calls } = load();
  for (const url of ['https://cdn.example.test/video.mp4', 'https://user@v26-reading-video.qznovelvod.com/video',
    'https://v26-reading-video.qznovelvod.com:444/video', 'http://v26-reading-video.qznovelvod.com/video',
    'https://v26-reading-video.qznovelvod.com.evil.test/video']) {
    context.media = { url, quality: 1080 };
    assert.equal(run('prepareVideoMedia(media).url'), url);
  }
  assert.equal(calls.length, 0);
  for (const url of ['https://cdn.fqnovelvod.com/video', 'https://cdn.douyinvod.com/video']) {
    context.media = { url, quality: 1080 };
    assert.equal(run('prepareVideoMedia(media).url'), url);
  }
  assert.equal(calls.length, 2);
});

test('a healthy lower-quality fallback removes rejected higher-quality routes', () => {
  const { run, host, lower } = load();
  host.fetch = request => request.url === lower.url ? { status: 206, body: '\x00\x00\x04\x00ftypisom' }
    : { status: 403, body: 'Forbidden' };
  const actual = run('prepareVideoMedia(media)');
  assert.equal(actual.url, lower.url);
  assert.equal(actual.quality, 720);
  assert.ok(actual.variants.every(option => option.quality === 720));
});

test('the validated CDN is preferred at each quality without permanently excluding other hosts', () => {
  const { context, run, host, primary, lower } = load();
  const lowerRejectedHost = { ...lower, url: 'https://v5-bd-daily-reading-video.qznovelvod.com/720p' };
  context.media.variants.splice(2, 0, lowerRejectedHost);
  host.fetch = request => request.url === primary.url ? { status: 403, body: 'Forbidden' }
    : { status: 206, body: '\x00\x00\x04\x00ftypisom' };
  const actual = run('prepareVideoMedia(media)');
  const lowerVariants = Array.from(actual.variants).filter(option => option.quality === 720);
  assert.equal(lowerVariants[0].url, lower.url);
  assert.equal(lowerVariants[1].url, lowerRejectedHost.url);
});

test('fast explicit failures still stop after three probes when more routes are present', () => {
  const { context, run, host, calls } = load();
  context.media.variants.push({ url: 'https://v26-reading-video.qznovelvod.com/540p', quality: 540 });
  host.fetch = request => { calls.push(request); return { status: 503, body: 'Unavailable' }; };
  const actual = run('prepareVideoMedia(media)');
  assert.equal(calls.length, 3);
  assert.equal(actual.quality, 540);
  assert.equal(actual.variants.length, 1);
});
