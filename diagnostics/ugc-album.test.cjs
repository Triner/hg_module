const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  const entries = new Map();
  const logs = [];
  const host = {
    source: 'hongguo',
    dramaId: id => 'hongguo:' + id,
    chapterId: (series, video) => 'hongguo:' + series + ':' + video,
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    base64Decode: text => new Uint8Array(Buffer.from(text, 'base64')),
    utf8Encode: text => new Uint8Array(Buffer.from(text)),
    utf8Decode: bytes => Buffer.from(bytes).toString('utf8'),
    preserveIntegers: text => text,
    cacheGet: key => entries.has(key) ? entries.get(key) : null,
    cacheSet: (key, value) => value === null ? entries.delete(key) : entries.set(key, value),
    exclusive: fn => fn(),
    log: text => logs.push(text),
  };
  const context = vm.createContext({ host, module: { exports: {} } });
  const run = script => vm.runInContext(script, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  return { context, run, entries, logs };
}

test('UGC album row parses album_info metadata, sets compact 合集 badge, and skips season pack lookup', () => {
  const { context, run } = load();
  context.row = {
    video_data: {
      series_id: '7703796278630566937',
      title: '水月凝锋',
      content_type: 1003,
      play_cnt: 3788953,
      album_info: {
        album_id: '7703796278630566937',
        title: '水月凝锋',
        intro: '水月凝锋简介',
        episode_cnt: 102,
        series_status: 0,
        cover: 'https://img.example/album.jpg',
        sub_title_list: ['更新至102集'],
        hot_score_text: '4371万热度',
      },
    },
  };
  const drama = run(`dramaFromRow(row, '短剧')`);
  assert.equal(drama.id, 'hongguo:7703796278630566937');
  assert.equal(drama.title, '水月凝锋');
  assert.equal(drama.totalEpisode, '102');
  assert.equal(drama.remark, '更新至102集');
  assert.equal(drama.heat, '4371万热度');
  assert.equal(drama.categoryName, '合集');
  assert.equal(drama.releaseStatus, 'ongoing');
  assert.equal(drama.badge, '合集\n共 102 集');

  run(`globalThis.packCalls = 0; appRequest = () => { packCalls++; return {data:{}}; };`);
  const enriched = run(`enrichCoverSeasons([dramaFromRow(row, '短剧')])[0]`);
  assert.equal(run('packCalls'), 0);
  assert.equal(enriched.badge, '合集\n共 102 集');
});

test('fetchVideoSearch merges tab_type=11 UGC albums while filtering out standalone 1001 clips', () => {
  const { run } = load();
  run(`fetchSearchNames = () => [];
    appRequest = (method, path, query) => {
      if (query.tab_type === '29') {
        return {
          search_tabs: [{
            tab_type: '29', has_more: false,
            data: [{ video_data: [{ series_id: '1000', series_title: '锋芒自昭来', episode_cnt: 60 }] }],
          }],
        };
      }
      if (query.tab_type === '11') {
        return {
          search_tabs: [{
            tab_type: '11', has_more: false,
            data: [
              { video_data: [{ series_id: '7703796278630566937', title: '水月凝锋', content_type: 1003, album_info: { album_id: '7703796278630566937', title: '水月凝锋', episode_cnt: 102 } }] },
              { video_data: [{ series_id: '7703798476437457945', title: '水月凝锋 (1)', content_type: 1001 }] },
            ],
          }],
        };
      }
      throw new Error('unexpected tab_type');
    };`);
  const res = run(`fetchVideoSearch('水月凝锋')`);
  assert.deepEqual(Array.from(res.items.map(item => item.sourceId)), ['7703796278630566937', '1000']);
  assert.equal(res.items[0].title, '水月凝锋');
  assert.equal(res.items[0].totalEpisode, '102');
});

test('appDetail resolves content_type=1003 via album_detail into content_type=1001 chapters', () => {
  const { run } = load();
  run(`appRequest = (method, path, query, payload) => {
    if (path === paths.videoDetail) {
      return { data: { video_data: { series_id: '7703796278630566937', content_type: 1003, episode_cnt: 0, video_list: [] } } };
    }
    if (path === paths.albumDetail) {
      if (query.album_id !== '7703796278630566937') throw new Error('bad album_id');
      return {
        data: {
          album_data: {
            album_id: '7703796278630566937', title: '水月凝锋', intro: '合集简介', episode_cnt: 2, series_status: 1,
            video_detail_list: [
              { series_id: '7703798474474540057', content_type: 1001, series_title: '水月凝锋 (2)', video_list: [{ vid_index: 2, vertical: true }] },
              { series_id: '7703798476437457945', content_type: 1001, series_title: '水月凝锋 (1)', video_list: [{ vid_index: 1, vertical: true }] },
            ],
          },
        },
      };
    }
    throw new Error('unexpected path ' + path);
  };`);
  const entry = run(`appDetail('7703796278630566937')`);
  assert.equal(entry.drama.title, '水月凝锋');
  assert.equal(entry.chapters.length, 2);
  assert.equal(entry.chapters[0].currentEpisode, 1);
  assert.equal(entry.chapters[0].videoUrl, 'hongguo-cenc://7703798476437457945?content_type=1001');
  assert.equal(entry.chapters[1].currentEpisode, 2);
  assert.equal(entry.chapters[1].videoUrl, 'hongguo-cenc://7703798474474540057?content_type=1001');
  assert.deepEqual(JSON.parse(run(`JSON.stringify(danmakuIds({dramaId:'hongguo:7703796278630566937', chapter:{source:'hongguo', videoUrl:'hongguo-cenc://7703798476437457945?content_type=1001'}}))`)),
    { series: '7703796278630566937', video: '7703798476437457945' });
});

test('UGC playback uses content_type 1001 payloads, extracts 1001 map responses, and isolates route preference cache', () => {
  const { context, run } = load();
  const singlePayload = run(`sdkPlaybackPayload('7703798476437457945', sdkModelRoutes[0], 1001)`);
  assert.equal(singlePayload.content_type, 1001);
  assert.equal(singlePayload.video_id, '7703798476437457945');

  const multiPayload = run(`sdkPlaybackPayload('7703798476437457945', sdkModelRoutes[1], 1001)`);
  assert.deepEqual(Array.from(multiPayload.mixed_video_id_map['1001']), ['7703798476437457945']);

  context.resp = { code: 0, data: { '1001': { '7703798476437457945': { video_model: { video_id: 'v-ugc', video_list: [{}] } } } } };
  assert.equal(run(`sdkExtractModel(resp, '7703798476437457945', false, 1001).video_id`), 'v-ugc');

  run(`cacheWrite('sdk-model-route:123', 'reading-multi', sdkModelRouteTTL);
    globalThis.picked = [];
    sdkRequest = (session, profile, sdk, payload, route) => {
      picked.push({ route: route.id, ct: payload.content_type || null });
      return { url: 'https://media.example/video.mp4' };
    };
    sdkPlaybackMedia({}, { device_id: '123' }, '7703798476437457945', 1001);
    sdkPlaybackMedia({}, { device_id: '123' }, '100', 1);`);
  assert.deepEqual(JSON.parse(run('JSON.stringify(picked)')), [
    { route: 'sinfonline-single', ct: 1001 },
    { route: 'reading-multi', ct: null },
  ]);
});
