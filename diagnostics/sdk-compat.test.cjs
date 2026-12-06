const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { test } = require('node:test');

function load() {
  const bytes = value => Buffer.from(value);
  const host = {
    source: 'hongguo',
    hexDecode: value => new Uint8Array(Buffer.from(value, 'hex')),
    base64Encode: value => bytes(value).toString('base64'),
    base64Decode: value => new Uint8Array(Buffer.from(value, 'base64')),
    utf8Encode: value => new Uint8Array(Buffer.from(value)),
    utf8Decode: value => bytes(value).toString('utf8'),
    randomBytes: size => new Uint8Array(crypto.randomBytes(size)),
    aesCbcEncrypt(key, iv, plain) {
      const cipher = crypto.createCipheriv('aes-128-cbc', bytes(key), bytes(iv));
      cipher.setAutoPadding(false);
      return new Uint8Array(Buffer.concat([cipher.update(bytes(plain)), cipher.final()]));
    },
    aesCbcDecrypt(key, iv, sealed) {
      const cipher = crypto.createDecipheriv('aes-128-cbc', bytes(key), bytes(iv));
      cipher.setAutoPadding(false);
      return new Uint8Array(Buffer.concat([cipher.update(bytes(sealed)), cipher.final()]));
    },
  };
  const context = vm.createContext({ host, module: { exports: {} } });
  const run = source => vm.runInContext(source, context);
  run(fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  run(`function testResponse(compressed, expected) {
    const container = concatBytes(playbackV5Le32(expected), compressed);
    const padding = (8 - container.length % 8) & 7;
    const start = 1 + ((padding - 1) & 3);
    const frame = new Uint8Array(container.length + 8 + padding);
    frame[0] = padding;
    frame.set(container, start);
    const crc = sdkCrc16(container);
    const crcOffset = start >= 3 ? 1 : start + container.length;
    frame[crcOffset] = crc >>> 8;
    frame[crcOffset + 1] = crc & 255;
    const nonce = new Uint8Array([1, 2, 3, 4]);
    const encrypted = sdkXtea(frame, nonce, false);
    const key = host.hexDecode(sdkCommonKeyHex);
    const ciphertext = host.aesCbcEncrypt(key.slice(0, 16), key.slice(16),
      pad16(concatBytes([encrypted[0] ^ 3], encrypted, nonce)));
    const packet = [];
    varintField(packet, 1, 0x20120312 * 2);
    varintField(packet, 2, 2);
    bytesField(packet, 6, ciphertext);
    return new Uint8Array(packet);
  }`);
  return { context, run };
}

test('bundled zlib decodes stored, fixed and dynamic SDK payloads on the old host', () => {
  const { context, run } = load();
  const plain = run(`playbackV5Proto([[1, 'synthetic-session-token'], [2, 202]])`);
  for (const options of [{ level: 0 }, { strategy: zlib.constants.Z_FIXED }, { level: 9 }]) {
    context.compressed = new Uint8Array(zlib.deflateSync(plain, options));
    context.expected = plain.length;
    const token = run('sdkDecodeToken(testResponse(compressed, expected))');
    assert.equal(token.token, 'synthetic-session-token');
    assert.equal(token.status, 202);
  }
  assert.equal(run('typeof host.zlibCompress'), 'undefined');
  assert.equal(run('typeof module.exports.resolveMedia'), 'function');
});

test('fallback compression produces a standard zlib stream accepted by Node', () => {
  const { context, run } = load();
  const data = crypto.randomBytes(2048);
  context.input = new Uint8Array(data);
  const compressed = run('sdkZlibFallback.zlibSync(input)');
  assert.deepEqual(zlib.inflateSync(compressed), data);
  assert.equal(run('typeof sdkZlibFallback.unzlibSync'), 'function');
});

test('SDK decoder rejects corrupt checksums, truncated output and oversized declarations', () => {
  const { context, run } = load();
  const plain = run(`playbackV5Proto([[1, 'synthetic-session-token'], [2, 200]])`);
  const compressed = zlib.deflateSync(plain);
  context.compressed = new Uint8Array(compressed);
  context.expected = plain.length - 1;
  assert.throws(() => run('sdkDecodeToken(testResponse(compressed, expected))'), /校验失败|长度无效/);
  context.expected = plain.length;
  compressed[compressed.length - 1] ^= 1;
  context.compressed = new Uint8Array(compressed);
  assert.throws(() => run('sdkDecodeToken(testResponse(compressed, expected))'), /校验失败/);
  context.expected = 64 * 1024 + 1;
  assert.throws(() => run('sdkDecodeToken(testResponse(compressed, expected))'), /过大或无效/);
});
