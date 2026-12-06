const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function load() {
  let now = 1800000000000;
  const entries = new Map();
  const calls = [];
  const logs = [];
  class TestDate extends Date { static now() { return now; } }
  const host = {
    source: 'hongguo',
    dramaId: id => 'hongguo:' + id,
    hexDecode: text => new Uint8Array(Buffer.from(text, 'hex')),
    cacheGet(key) {
      const item = entries.get(key);
      return item && item.expires > now ? item.value : null;
    },
    cacheSet(key, value, ttl) { entries.set(key, { value, expires: ttl ? now + ttl : Infinity }); },
    log: text => logs.push(text),
  };
  const context = vm.createContext({ host, module: { exports: {} }, Date: TestDate });
  const run = script => vm.runInContext(script, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  context.request = (method, address, extra, body, options) => {
    const payload = JSON.parse(body);
    calls.push({ method, address, payload, options });
    const data = {};
    for (const id of payload.req_ids.map(String)) {
      data[id] = { base_info: { series_id: id }, album_info: {
        album_id: 0, album_serial_count: 0, series_in_album_order: 0,
      } };
    }
    return { data };
  };
  run('appRequest = (...args) => request(...args);');
  const drama = (sourceId, title = '测试剧第二季') => ({ id: 'hongguo:' + sourceId, source: 'hongguo', sourceId,
    title, totalEpisode: '66', remark: '共66集' });
  return { context, run, calls, logs, drama, advance: milliseconds => { now += milliseconds; } };
}

test('complete album data renders current and total seasons while retaining episode count', () => {
  const { context, run, drama } = load();
  context.drama = drama('200');
  run(`rememberCoverSeasons('200', {album_id:'900',album_serial_count:3,album_series_ids:['100','200','300']});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '第2季\n共3季\n共 66 集');
  context.drama = drama('100', '测试剧');
  assert.equal(run('coverSeasonBadge(drama).badge'), '第1季\n共3季\n共 66 集');
});

test('inconsistent official count uses recorded seasons instead of inventing a complete total', () => {
  const { context, run, drama } = load();
  context.drama = drama('200');
  run(`rememberCoverSeasons('200', {album_id:'900',album_serial_count:4,album_series_ids:['100','200','300']});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '第2季\n已收录3季\n共 66 集');
});

test('a missing season response preserves explicit Chinese season suffixes and does not assume one season', () => {
  const { context, run, drama } = load();
  context.drama = drama('100', '测试剧第二十二季');
  assert.equal(run('coverSeasonBadge(drama).badge'), '第22季\n共 66 集');
  context.drama = drama('200', '没有分季线索的剧');
  assert.equal(run('coverSeasonBadge(drama).badge'), '季数待确认\n共 66 集');
});

test('official no-album metadata is distinguished from unknown or missing data', () => {
  const { context, run, drama } = load();
  context.drama = drama('100', '独立剧');
  run(`rememberCoverSeasons('100', {album_id:0,album_serial_count:0,series_in_album_order:0});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '未分季\n共 66 集');
  context.drama = drama('200', '测试剧第二季');
  run(`rememberCoverSeasons('200', {album_id:0,album_serial_count:0,series_in_album_order:0});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '第2季\n共 66 集');
  assert.equal(run(`rememberCoverSeasons('300', {album_id:0,album_serial_count:5})`), null);
});

test('one page performs one batch lookup, reuses sibling season cache, and refreshes after expiry', () => {
  const { context, run, calls, drama, advance } = load();
  context.items = [drama('100', '剧一'), drama('200', '剧二'), drama('100', '剧一')];
  run('enrichCoverSeasons(items); enrichCoverSeasons(items);');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].payload.req_ids, [100, 200]);
  assert.ok(calls[0].payload.req_fields.includes('album_series_ids'));
  advance(6 * 60 * 60 * 1000 + 1);
  run('enrichCoverSeasons(items);');
  assert.equal(calls.length, 2);
});

test('batch lookups retain 64-bit IDs without rounding them through JavaScript numbers', () => {
  const { context, run, calls, drama } = load();
  context.items = [drama('7708645410700528665', '独立的合集')];
  context.request = (method, address, extra, body) => {
    calls.push(body);
    assert.match(body, /\[7708645410700528665\]/);
    return { data: { '7708645410700528665': { base_info: { series_id: '7708645410700528665' }, album_info: {
      album_id: '900', album_serial_count: 1, album_series_ids: ['7708645410700528665'],
    } } } };
  };
  assert.equal(run('enrichCoverSeasons(items)[0].badge'), '第1季\n共1季\n共 66 集');
});

test('a failed optional lookup does not fail the page or trigger a request for every card', () => {
  const { context, run, calls, logs, drama, advance } = load();
  context.items = Array.from({ length: 20 }, (_, index) => drama(String(100 + index)));
  context.request = () => { calls.push('failure'); throw new Error('network unavailable'); };
  assert.equal(run('enrichCoverSeasons(items).length'), 20);
  assert.equal(run('enrichCoverSeasons(items).length'), 20);
  assert.equal(calls.length, 1);
  advance(2 * 60 * 1000 + 1);
  run('enrichCoverSeasons(items)');
  assert.equal(calls.length, 2);
  assert.ok(logs.every(line => !line.includes('network unavailable')));
});

test('large lists are chunked and stop lookup work at the shared time budget', () => {
  const { context, run, calls, drama, advance } = load();
  context.items = Array.from({ length: 150 }, (_, index) => drama(String(100 + index)));
  context.request = (method, address, extra, body, options) => {
    calls.push({ payload: JSON.parse(body), options });
    advance(800);
    return { data: {} };
  };
  assert.equal(run('enrichCoverSeasons(items).length'), 150);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.payload.req_ids.length <= 60));
  assert.equal(calls[0].options.deadline, calls[1].options.deadline);
});

test('wrong series responses, duplicate IDs and unsafe numeric IDs cannot generate a total', () => {
  const { context, run, drama } = load();
  context.items = [drama('100')];
  context.request = () => ({ data: { '100': { base_info: { series_id: '999' }, album_info: {
    album_id: '900', album_serial_count: 2, album_series_ids: ['100', '200'],
  } } } });
  assert.equal(run('enrichCoverSeasons(items)[0].badge'), '第2季\n共 66 集');
  for (const ids of [['100', '100'], ['200', '300'], ['100', 7708645410700528665]]) {
    context.album = { album_id: '900', album_serial_count: 2, album_series_ids: ids };
    assert.equal(run(`rememberCoverSeasons('100', album)`), null);
  }
});

test('existing badges are retained and enriching a card repeatedly never duplicates the season line', () => {
  const { context, run, drama } = load();
  context.drama = { ...drama('100'), badge: '更新至66集' };
  assert.equal(run('coverSeasonBadge(coverSeasonBadge(drama)).badge'), '第2季\n更新至66集');
  run(`rememberCoverSeasons('100', {album_id:'900',album_serial_count:2,album_series_ids:['200','100']});`);
  assert.equal(run('coverSeasonBadge(coverSeasonBadge(drama)).badge'), '第2季\n共2季\n更新至66集');
});

test('audio books and dramas belonging to another source do not acquire video season badges', () => {
  const { context, run, calls } = load();
  context.items = [
    { id: 'hongguo:book-123', source: 'hongguo', sourceId: 'book-123', title: '听书', badge: '共100章' },
    { id: 'other:123', source: 'other', sourceId: '123', title: '另一站源', badge: '原角标' },
  ];
  const actual = run('enrichCoverSeasons(items)');
  assert.equal(actual[0].badge, '共100章');
  assert.equal(actual[1].badge, '原角标');
  assert.equal(calls.length, 0);
});

test('public listing wrappers preserve pagination while adding a cover badge before opening details', () => {
  const { run, calls } = load();
  run(`recommendations = () => ({items:[{id:'hongguo:100',source:'hongguo',sourceId:'100',title:'剧',totalEpisode:'10'}],cursor:{offset:5},hasMore:true});`);
  const page = run(`module.exports.recommendations('comic_series', null, [])`);
  assert.equal(page.items[0].badge, '未分季\n共 10 集');
  assert.equal(page.cursor.offset, 5);
  assert.equal(page.hasMore, true);
  assert.equal(calls.length, 1);
});

test('embedded album metadata adds a badge without a separate network request', () => {
  const { context, run, calls } = load();
  context.row = { series_id: '200', series_title: '示例第二部', episode_cnt: 88,
    album_info: { album_id: '900', album_serial_count: 2, album_series_ids: ['100', '200'] } };
  assert.equal(run(`dramaFromRow(row, '短剧').badge`), '第2部\n共2部\n共 88 集');
  assert.equal(calls.length, 0);
});

test('a missing season in the album cannot renumber the season written in the title', () => {
  const { context, run, drama } = load();
  context.drama = drama('300', '示例第三季');
  run(`rememberCoverSeasons('300', {album_id:'900',album_serial_count:3,album_series_ids:['100','300'],series_in_album_order:3});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '第3季\n已收录2季\n共 66 集');
});

test('official season order is used when the title does not include a season number', () => {
  const { context, run, drama } = load();
  context.drama = drama('300', '示例续篇');
  run(`rememberCoverSeasons('300', {album_id:'900',album_serial_count:3,album_series_ids:['100','300'],series_in_album_order:3});`);
  assert.equal(run('coverSeasonBadge(drama).badge'), '第3季\n已收录2季\n共 66 集');
});

test('compact season lines fit narrow covers and migrate old labels without duplication', () => {
  const { context, run, drama } = load();
  context.drama = { ...drama('100'), badge: '第2季 · 已收录11季\n共 66 集' };
  run(`rememberCoverSeasons('100', {album_id:'900',album_serial_count:2,album_series_ids:['200','100']});`);
  const badge = run('coverSeasonBadge(coverSeasonBadge(drama)).badge');
  assert.equal(badge, '第2季\n共2季\n共 66 集');
  assert.ok(badge.split('\n').every(line => Array.from(line).length <= 10));
});
