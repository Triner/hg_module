const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  const logs = [];
  const host = {
    source: 'hongguo',
    preserveIntegers: text => text,
    log: text => logs.push(text),
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    base64Decode: text => new Uint8Array(Buffer.from(text, 'base64')),
    base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    utf8Decode: bytes => Buffer.from(bytes).toString('utf8'),
    sha512: bytes => new Uint8Array(crypto.createHash('sha512').update(Buffer.from(bytes)).digest()),
    aesCbcDecrypt(key, iv, data) {
      const cipher = crypto.createDecipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(iv));
      cipher.setAutoPadding(false);
      return new Uint8Array(Buffer.concat([cipher.update(Buffer.from(data)), cipher.final()]));
    },
    parseUrl(text) {
      const url = new URL(text);
      return { scheme: url.protocol.slice(0, -1), hostname: url.hostname, port: url.port,
        path: url.pathname, query: url.search.slice(1), userInfo: !!(url.username || url.password) };
    },
  };
  const context = vm.createContext({ host, module: { exports: {} } });
  const run = text => vm.runInContext(text, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  const address = 'https://media.qznovelvod.com/episode-one.mp4';
  const info = { video_id: 'internal-video-one', video_duration: 66,
    video_list: { video_1: { main_url: Buffer.from(address).toString('base64'), codec_type: 'h264',
      definition: '1080p', vwidth: 1920, vheight: 1080, encrypt: false } } };
  context.model = { video_id: 'internal-video-one', video_duration: 66.25,
    dynamic_video: { dynamic_type: 'segment_base', dynamic_video_list: [{}], dynamic_audio_list: [{}] },
    fallback_api: { fallback_api: 'https://vas-lf-x.snssdk.com/video/fplay/1/opaque/internal-video-one?format_type=dash&force_fids=dash-source&ptoken=synthetic-private-token' } };
  host.fetch = request => ({ status: 200, body: JSON.stringify({ code: 0, video_info: { code: 0, data: info } }) });
  return { context, host, run, logs, info, address };
}

test('DASH model requests a muxed MP4 from the same episode fallback and reads flat metadata', () => {
  const { context, host, run, logs, info, address } = load();
  const requests = [];
  host.fetch = request => {
    requests.push(request);
    return { status: 200, body: JSON.stringify({ code: 0, video_info: { code: 0, data: info } }) };
  };
  const media = run('sdkFallbackMedia(model)');
  assert.equal(requests.length, 1);
  const url = new URL(requests[0].url);
  assert.equal(url.hostname, 'vas-lf-x.snssdk.com');
  assert.equal(url.pathname, '/video/fplay/1/opaque/internal-video-one');
  assert.equal(url.searchParams.get('format_type'), 'mp4');
  assert.equal(url.searchParams.has('force_fids'), false);
  assert.equal(url.searchParams.get('ptoken'), 'synthetic-private-token');
  assert.equal(media.url, address);
  assert.equal(media.quality, 1080);
  assert.equal(media.durationMs, 66000);
  assert.ok(logs.every(line => !line.includes('synthetic-private-token')));
  context.info = info;
  info.video_list.video_1.encrypt = true;
  assert.throws(() => run('selectAppMedia(info)'), /媒体密钥不可用/);
});

test('fallback refuses a different internal video, shortened preview or non-finite duration', () => {
  const { context, run, info } = load();
  info.video_id = 'different-video';
  assert.throws(() => run('sdkFallbackMedia(model)'), /编号或完整时长不匹配/);
  info.video_id = 'internal-video-one';
  info.video_duration = 12;
  assert.throws(() => run('sdkFallbackMedia(model)'), /编号或完整时长不匹配/);
  context.model.video_duration = info.video_duration = '1e999';
  assert.throws(() => run('sdkFallbackMedia(model)'), /编号或完整时长不匹配/);
});

test('unsupported fallback URLs are rejected before a network request', () => {
  const { context, run, host } = load();
  host.fetch = () => { throw new Error('unexpected network request'); };
  for (const url of ['https://other.example/video/fplay/1/a',
    'https://user@vas-lf-x.snssdk.com/video/fplay/1/a',
    'https://vas-lf-x.snssdk.com:444/video/fplay/1/a',
    'https://vas-lf-x.snssdk.com/unrelated']) {
    context.model.fallback_api.fallback_api = url;
    assert.throws(() => run('sdkFallbackMedia(model)'), /备用播放入口不受支持/);
  }
});

test('encrypted fallback URLs use their key_seed and reject an invalid envelope', () => {
  const { context, run, address } = load();
  const seed = Buffer.from('synthetic-url-seed');
  const salt = Buffer.from('4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58', 'hex');
  const first = crypto.createHash('sha512').update(seed).digest();
  const derived = crypto.createHash('sha512').update(Buffer.concat([first, salt])).digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32));
  const data = Buffer.concat([Buffer.from([0xa8, 0, 1, 0]), cipher.update(address), cipher.final()]);
  context.encoded = data.toString('base64');
  context.seed = seed.toString('base64');
  assert.equal(run('decodeSpadeUrl(encoded, seed)'), address);
  data[0] = 0;
  context.encoded = data.toString('base64');
  assert.throws(() => run('decodeSpadeUrl(encoded, seed)'), /地址封装无效/);
});

test('empty or corrupt backup addresses do not discard a working primary address', () => {
  const { context, run, address } = load();
  context.info = { main_url: address, backup_url: '', backup_url_1: 'invalid',
    backup_url_list: ['https://media.qznovelvod.com/backup.mp4'] };
  const result = run('mediaAddresses(info, "eA==")');
  assert.deepEqual(Array.from(result), [address, 'https://media.qznovelvod.com/backup.mp4']);
  context.info.main_url = 'invalid';
  context.info.backup_url_list = [];
  assert.throws(() => run('mediaAddresses(info, "eA==")'), /地址封装无效/);
});

test('MP4 negotiation drops DASH file restrictions while preserving opaque query bytes', () => {
  const { context, run } = load();
  const base = 'https://vas-lf-x.snssdk.com/video/fplay/1/opaque/internal-video-one';
  context.url = base + '?ptoken=a%2Bb%2Fc%3D&force_fids=first&%66orce_fids=second&other_force_fids=keep&format_type=dash&format_type=mp4#ignored';
  assert.equal(run('sdkMP4FallbackUrl(url)'), base + '?ptoken=a%2Bb%2Fc%3D&other_force_fids=keep&format_type=mp4');
  context.url = base;
  assert.equal(run('sdkMP4FallbackUrl(url)'), base + '?format_type=mp4');
  context.url = base + '?ptoken=a%2Bb%2Fc%3D&codec_type=4&%63odec_type=4&encode_user_tag=only_roi_vcube_improve_1&force_fids=abc';
  assert.equal(
    run('sdkMP4FallbackUrl(url, { codecType: "1" })'),
    base + '?ptoken=a%2Bb%2Fc%3D&codec_type=1&encode_user_tag=only_roi_vcube_improve_1&format_type=mp4'
  );
  assert.equal(
    run('sdkMP4FallbackUrl(url, { codecType: "0", dropEncodeTag: true })'),
    base + '?ptoken=a%2Bb%2Fc%3D&codec_type=0&format_type=mp4'
  );
});

test('compatible codec fallback requests H.265 first and falls back to H.264 without encode_user_tag', () => {
  const { context, host, run, logs, address } = load();
  context.model = {
    video_id: 'internal-video-one',
    video_duration: 48.234,
    video_list: [
      { codec_type: 'bytevc2', definition: '1080p', main_url: Buffer.from(address).toString('base64'), encrypt: false },
    ],
    fallback_api: {
      fallback_api: 'https://vas-lf-x.snssdk.com/video/fplay/1/opaque/internal-video-one?codec_type=4&encode_user_tag=only_roi_vcube_improve_1&force_fids=abc&ptoken=secret-token-value',
    },
  };
  assert.throws(() => run('selectAppMedia(model)'), err => err.noCompatibleMedia === true && err.unsupportedCodec === true);

  // Case 1: codec_type=1 returns 1080p H.265 immediately
  const requests = [];
  const h265Info = {
    video_id: 'internal-video-one',
    video_duration: 48.234,
    video_list: {
      video_1: { main_url: Buffer.from(address).toString('base64'), codec_type: 'h265', definition: '1080p', vwidth: 1080, vheight: 1920, encrypt: false },
    },
  };
  host.fetch = request => {
    requests.push(request);
    return { status: 200, body: JSON.stringify({ code: 0, video_info: { code: 0, data: h265Info } }) };
  };
  const media1 = run('sdkFallbackMedia(model, undefined, { compatibleCodec: true })');
  assert.equal(requests.length, 1);
  const url1 = new URL(requests[0].url);
  assert.equal(url1.searchParams.get('codec_type'), '1');
  assert.equal(url1.searchParams.get('format_type'), 'mp4');
  assert.equal(url1.searchParams.get('encode_user_tag'), 'only_roi_vcube_improve_1');
  assert.equal(url1.searchParams.has('force_fids'), false);
  assert.equal(media1.url, address);
  assert.equal(media1.quality, 1080);
  assert.ok(logs.every(line => !line.includes('secret-token-value')));

  // Case 2: codec_type=1 still returns bytevc2-only -> retries codec_type=0 without encode_user_tag
  requests.length = 0;
  const h264Address = 'https://media.qznovelvod.com/episode-h264.mp4';
  const bytevc2Info = {
    video_id: 'internal-video-one',
    video_duration: 48.234,
    video_list: {
      video_1: { main_url: Buffer.from(address).toString('base64'), codec_type: 'bytevc2', definition: '1080p', encrypt: false },
    },
  };
  const h264Info = {
    video_id: 'internal-video-one',
    video_duration: 48.234,
    video_list: {
      video_1: { main_url: Buffer.from(h264Address).toString('base64'), codec_type: 'h264', definition: '720p', vwidth: 720, vheight: 1280, encrypt: false },
    },
  };
  host.fetch = request => {
    requests.push(request);
    const u = new URL(request.url);
    const data = u.searchParams.get('codec_type') === '0' ? h264Info : bytevc2Info;
    return { status: 200, body: JSON.stringify({ code: 0, video_info: { code: 0, data } }) };
  };
  const media2 = run('sdkFallbackMedia(model, undefined, { compatibleCodec: true })');
  assert.equal(requests.length, 2);
  const url2 = new URL(requests[1].url);
  assert.equal(url2.searchParams.get('codec_type'), '0');
  assert.equal(url2.searchParams.has('encode_user_tag'), false);
  assert.equal(url2.searchParams.has('force_fids'), false);
  assert.equal(media2.url, h264Address);
  assert.equal(media2.quality, 720);
});

test('DASH fallback also falls back to compatible codec if initial MP4 response is bytevc2-only', () => {
  const { context, host, run, address } = load();
  const requests = [];
  const bytevc2Info = {
    video_id: 'internal-video-one',
    video_duration: 66,
    video_list: {
      video_1: { main_url: Buffer.from(address).toString('base64'), codec_type: 'bytevc2', definition: '1080p', encrypt: false },
    },
  };
  const h265Address = 'https://media.qznovelvod.com/episode-h265.mp4';
  const h265Info = {
    video_id: 'internal-video-one',
    video_duration: 66,
    video_list: {
      video_1: { main_url: Buffer.from(h265Address).toString('base64'), codec_type: 'h265', definition: '1080p', encrypt: false },
    },
  };
  host.fetch = request => {
    requests.push(request);
    const u = new URL(request.url);
    const data = u.searchParams.get('codec_type') === '1' ? h265Info : bytevc2Info;
    return { status: 200, body: JSON.stringify({ code: 0, video_info: { code: 0, data } }) };
  };
  const media = run('sdkFallbackMedia(model)');
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[0].url).searchParams.has('codec_type'), false);
  assert.equal(new URL(requests[1].url).searchParams.get('codec_type'), '1');
  assert.equal(media.url, h265Address);
});

test('sdkRequest recovers from a bytevc2-only primary model using fallback_api without failing the route', () => {
  const { host, run, address } = load();
  host.reserve = () => 1;
  host.utf8Encode = text => new Uint8Array(Buffer.from(text));
  const h265Address = 'https://media.qznovelvod.com/episode-h265-from-route.mp4';
  const requests = [];
  host.fetch = request => {
    requests.push(request);
    if (request.method === 'POST') {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            video_model: JSON.stringify({
              video_id: 'internal-video-one',
              video_duration: 48.234,
              video_list: [
                { codec_type: 'bytevc2', definition: '1080p', main_url: Buffer.from(address).toString('base64'), encrypt: false },
              ],
              fallback_api: {
                fallback_api: 'https://vas-lf-x.snssdk.com/video/fplay/1/opaque/internal-video-one?codec_type=4&force_fids=abc&ptoken=tok',
              },
            }),
          },
        }),
      };
    }
    return {
      status: 200,
      body: JSON.stringify({
        code: 0,
        video_info: {
          code: 0,
          data: {
            video_id: 'internal-video-one',
            video_duration: 48.234,
            video_list: {
              video_1: { main_url: Buffer.from(h265Address).toString('base64'), codec_type: 'h265', definition: '1080p', encrypt: false },
            },
          },
        },
      }),
    };
  };
  run(`signPlaybackV5 = (base) => ({ url: base, headers: {} });`);
  const media = run(`sdkRequest({ publicProfile: true, sequence: 0 }, { iid: '1', device_id: '2' }, false, sdkPlaybackPayload('7704236589773245464', sdkModelRoutes[0]), sdkModelRoutes[0])`);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[1].method, 'GET');
  assert.equal(new URL(requests[1].url).searchParams.get('codec_type'), '1');
  assert.equal(media.url, h265Address);
  assert.equal(media.quality, 1080);
});
