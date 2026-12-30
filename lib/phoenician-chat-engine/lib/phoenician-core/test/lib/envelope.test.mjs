import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  TIMESTAMP_BYTES,
  FRAME_TYPE_BYTES,
  LIFETIME_BYTES,
  PAYLOAD_HEADER_BYTES,
  MESSAGE_LIFETIMES,
  NO_LIFETIME,
  lifetimeClass,
  isMessageLifetime,
  checkExpiry,
  DEFAULT_FRESHNESS_WINDOW_SECONDS,
  checkFreshness,
  MAX_MESSAGE_BYTES,
  paddingStep,
  bucketLength,
  paddedLength,
  randomBelow,
  buildPayload,
  parsePayload,
  messageCacheKey,
} from '../../js/lib/envelope.js';
import { codedError } from '../helpers/coded-error.mjs';

describe('checkFreshness', () => {
  const now = 1_700_000_000;

  test('a recent timestamp is ok', () => {
    assert.deepEqual(checkFreshness(now - 10, now), { status: 'ok', ageSeconds: 10 });
  });

  test('a timestamp exactly at the freshness window boundary is ok', () => {
    const result = checkFreshness(now - DEFAULT_FRESHNESS_WINDOW_SECONDS, now);
    assert.equal(result.status, 'ok');
  });

  test('a timestamp just past the freshness window is stale', () => {
    const result = checkFreshness(now - DEFAULT_FRESHNESS_WINDOW_SECONDS - 1, now);
    assert.equal(result.status, 'stale');
  });

  test('a timestamp within the future-clock-skew tolerance is ok', () => {
    const result = checkFreshness(now + 60, now);
    assert.equal(result.status, 'ok');
  });

  test('a timestamp beyond the future-clock-skew tolerance is future', () => {
    const result = checkFreshness(now + 61, now);
    assert.equal(result.status, 'future');
    assert.equal(result.ageSeconds, -61);
  });

  test('respects a custom windowSeconds', () => {
    assert.equal(checkFreshness(now - 100, now, 50).status, 'stale');
    assert.equal(checkFreshness(now - 100, now, 200).status, 'ok');
  });
});

// --- payload and padding ----------------------------------------------------------

describe('paddingStep / bucketLength', () => {
  test('step is 32 below 1,024 and doubles at each power of two above it', () => {
    for (const [x, step] of [[1, 32], [31, 32], [32, 32], [1023, 32], [1024, 64], [2047, 64], [2048, 128], [4095, 128], [4096, 256], [8192, 512], [65536, 2048]]) {
      assert.equal(paddingStep(x), step, `step(${x})`);
    }
  });

  test('step matches max(32, 2^(E - S)) with E = floor(log2 x), S = floor(log2 E) + 1', () => {
    for (let x = 2; x <= 70000; x += 1) {
      const e = Math.floor(Math.log2(x));
      const s = Math.floor(Math.log2(e)) + 1;
      assert.equal(paddingStep(x), Math.max(32, 2 ** (e - s)), `x=${x}`);
    }
  });

  test('any message of 27 bytes or less lands in the smallest (32-byte) bucket', () => {
    for (let m = 0; m <= 27; m += 1) assert.equal(bucketLength(TIMESTAMP_BYTES + m + 1), 32, `m=${m}`);
    assert.equal(bucketLength(TIMESTAMP_BYTES + 28 + 1), 64);
  });

  test('padded length depends only on the bucket, and adjacent buckets\' ranges tile with no overlap or gap', () => {
    const lowest = (c) => paddedLength(c, () => 0);
    const highest = (c) => paddedLength(c, (n) => n - 1);

    let previousBucket = null;
    let previousRange = null;
    for (let c = 1; c <= 70000; c += 1) {
      const bucket = bucketLength(c);
      const range = [lowest(c), highest(c)];
      assert.ok(range[0] >= c, `padded length must hold the content (c=${c})`);
      if (bucket === previousBucket) {
        assert.deepEqual(range, previousRange, `same bucket, same range (c=${c})`);
      } else if (previousRange) {
        assert.equal(range[0], previousRange[1] + 1, `ranges must tile at bucket ${bucket} (c=${c})`);
      } else {
        assert.equal(range[0], 32);
      }
      previousBucket = bucket;
      previousRange = range;
    }
  });

  test('padding costs at most 63 bytes below 993, 94 just below 1 KiB, and 12.5% from 1 KiB up', () => {
    for (let c = 1; c <= 70000; c += 1) {
      const worst = paddedLength(c, (n) => n - 1) - c;
      if (c < 993) assert.ok(worst <= 63, `c=${c}: ${worst}`);
      else if (c < 1024) assert.ok(worst <= 94, `c=${c}: ${worst}`);
      else assert.ok(worst <= c / 8, `c=${c}: ${worst}`);
    }
  });

  test('paddedLength draws the tail from exactly [0, step(bucket))', () => {
    for (const c of [5, 33, 1000, 1030, 4101]) {
      let asked;
      paddedLength(c, (n) => { asked = n; return 0; });
      assert.equal(asked, paddingStep(bucketLength(c)), `c=${c}`);
    }
  });
});

describe('randomBelow', () => {
  test('returns integers in [0, n)', () => {
    for (const n of [1, 2, 3, 22, 32, 256, 1000, 2 ** 31 + 1, 2 ** 32]) {
      for (let i = 0; i < 50; i += 1) {
        const r = randomBelow(n);
        assert.ok(Number.isInteger(r) && r >= 0 && r < n, `n=${n}: ${r}`);
      }
    }
    assert.equal(randomBelow(1), 0);
  });

  test('rejects an invalid bound', () => {
    for (const n of [0, -1, 1.5, 2 ** 32 + 1, NaN, '3']) {
      assert.throws(() => randomBelow(n), RangeError, `n=${n}`);
    }
  });

  test('rejection-samples instead of reducing modulo n (no bias for bounds that do not divide 2^32)', (t) => {
    // For n = 3, 2^32 - 1 is above the largest multiple of 3 that fits, so
    // a modulo reduction would map it to 0. It must be redrawn instead.
    const draws = [2 ** 32 - 1, 7];
    t.mock.method(crypto, 'getRandomValues', (buf) => { buf[0] = draws.shift(); return buf; });
    assert.equal(randomBelow(3), 7 % 3);
    assert.equal(draws.length, 0, 'expected a second draw after the rejected one');
  });

  test('is roughly uniform', () => {
    const counts = [0, 0, 0];
    for (let i = 0; i < 30000; i += 1) counts[randomBelow(3)] += 1;
    for (const count of counts) assert.ok(count > 9000 && count < 11000, `counts: ${counts}`);
  });
});

describe('buildPayload / parsePayload', () => {
  const ts = 0x01020304;

  test('lays out frameType(1) | timestamp(4, BE) | lifetime(4, BE) | message | 0x80 | zeros', () => {
    assert.equal(FRAME_TYPE_BYTES, 1);
    assert.equal(TIMESTAMP_BYTES, 4);
    assert.equal(LIFETIME_BYTES, 4);
    assert.equal(PAYLOAD_HEADER_BYTES, 9);
    const payload = buildPayload('hi', ts, () => 5, { lifetime: 86400 });
    assert.equal(payload.length, 32 + 5);
    assert.equal(payload[0], 0);
    assert.deepEqual(payload.slice(1, 5), new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(payload.slice(5, 9), new Uint8Array([0, 1, 0x51, 0x80]));
    assert.deepEqual(payload.slice(9, 11), new TextEncoder().encode('hi'));
    assert.equal(payload[11], 0x80);
    assert.ok(payload.slice(12).every((b) => b === 0));
    assert.deepEqual(buildPayload('hi', ts, () => 5).slice(5, 9), new Uint8Array(4));
  });

  test('every lifetime round trips, and anything else is a RangeError', () => {
    assert.deepEqual(MESSAGE_LIFETIMES, { '1h': 3600, '1d': 86400, '1w': 604800 });
    assert.ok(Object.isFrozen(MESSAGE_LIFETIMES));
    assert.equal(NO_LIFETIME, 0);
    for (const lifetime of [NO_LIFETIME, 3600, 86400, 604800]) {
      assert.deepEqual(parsePayload(buildPayload('x', ts, () => 0, { lifetime })), { frameType: 0, timestampSeconds: ts, lifetime, message: 'x' });
    }
    for (const lifetime of [1, 3599, 3601, 600, -3600, 3600.5, '3600', null, NaN, 2 ** 32 + 3600]) {
      assert.throws(() => buildPayload('x', ts, () => 0, { lifetime }), RangeError, String(lifetime));
    }
  });

  test('buildPayload refuses every frame type but 0 in this release; parsePayload reports the type it finds', () => {
    for (const frameType of [1, 2, 255, -1, '0', null]) {
      assert.throws(() => buildPayload('x', ts, () => 0, { frameType }), RangeError, String(frameType));
    }
    const rekey = buildPayload('x', ts, () => 0);
    rekey[0] = 1;
    assert.equal(parsePayload(rekey).frameType, 1);
  });

  test('lifetimeClass maps 1 hour to h, 1 day to d, 1 week and none to w, and anything else to null', () => {
    assert.equal(lifetimeClass(3600), 'h');
    assert.equal(lifetimeClass(86400), 'd');
    assert.equal(lifetimeClass(604800), 'w');
    assert.equal(lifetimeClass(NO_LIFETIME), 'w');
    for (const other of [1, 600, 3601, 4294967295, -1, '3600', null, undefined, 'toString', 'constructor']) {
      assert.equal(lifetimeClass(other), null, String(other));
      assert.equal(isMessageLifetime(other), false, String(other));
    }
  });

  test('checkExpiry: not expired at expiresAt, expired one second later, never for lifetime 0', () => {
    assert.deepEqual(checkExpiry(1000, 3600, 4600), { expired: false, expiresAt: 4600 });
    assert.deepEqual(checkExpiry(1000, 3600, 4601), { expired: true, expiresAt: 4600 });
    assert.deepEqual(checkExpiry(1000, 3600, 0), { expired: false, expiresAt: 4600 });
    assert.deepEqual(checkExpiry(1000, NO_LIFETIME, 2 ** 40), { expired: false, expiresAt: null });
  });

  test('the v5 header is 5 bytes longer than v4\'s, which moves a message up by at most one bucket', () => {
    const V4_HEADER_BYTES = 4;
    assert.equal(PAYLOAD_HEADER_BYTES - V4_HEADER_BYTES, 5);
    let moved = 0;
    for (let m = 0; m <= MAX_MESSAGE_BYTES; m += 1) {
      const before = bucketLength(V4_HEADER_BYTES + m + 1);
      const after = bucketLength(PAYLOAD_HEADER_BYTES + m + 1);
      assert.ok(after === before || after === before + paddingStep(before), `m=${m}: ${before} -> ${after}`);
      if (after !== before) moved += 1;
    }
    assert.ok(moved > 0 && moved < MAX_MESSAGE_BYTES / 4, String(moved));
  });

  test('round trips text of every kind, including trailing NULs and the empty string', () => {
    for (const message of ['', 'ok', 'a\u0000', '\u0000\u0000', 'שלום עולם', '你好，世界', 'Café 🔐', '\u0080'.repeat(10), 'x'.repeat(MAX_MESSAGE_BYTES)]) {
      for (const rand of [() => 0, (n) => n - 1, randomBelow]) {
        assert.deepEqual(parsePayload(buildPayload(message, ts, rand)), { frameType: 0, timestampSeconds: ts, lifetime: 0, message });
      }
    }
  });

  test('round trips at every bucket boundary up to the size cap', () => {
    for (let m = 0; m <= MAX_MESSAGE_BYTES; m += 1) {
      const c = PAYLOAD_HEADER_BYTES + m + 1;
      if (bucketLength(c) === c || bucketLength(c + 1) !== bucketLength(c)) {
        const message = 'y'.repeat(m);
        assert.equal(parsePayload(buildPayload(message, ts)).message, message, `m=${m}`);
      }
    }
  });

  test('accepts exactly MAX_MESSAGE_BYTES and rejects one more byte', () => {
    assert.equal(MAX_MESSAGE_BYTES, 4096);
    assert.doesNotThrow(() => buildPayload('x'.repeat(MAX_MESSAGE_BYTES), ts));
    assert.throws(() => buildPayload('x'.repeat(MAX_MESSAGE_BYTES + 1), ts), /Message too long/);
    // The cap is on UTF-8 bytes, not characters.
    assert.throws(() => buildPayload('é'.repeat(MAX_MESSAGE_BYTES / 2 + 1), ts), /Message too long/);
  });

  test('parsePayload rejects a payload with no marker, or a marker inside the header', () => {
    assert.throws(() => parsePayload(new Uint8Array(32)), /padding marker/);
    assert.throws(() => parsePayload(new Uint8Array([0, 1, 2, 3, 0x80, 0, 0])), /padding marker/);
    assert.throws(() => parsePayload(new Uint8Array([0, 1, 2, 3, 4, 0, 0, 0, 0x80, 0])), /padding marker/);
    assert.throws(() => parsePayload(new Uint8Array([0, 1, 2, 3, 4, 0, 0, 0, 0, 0x41, 0x7f])), /padding marker/);
    assert.deepEqual(parsePayload(new Uint8Array([0, 1, 2, 3, 4, 0, 0, 0, 0, 0x80, 0])), { frameType: 0, timestampSeconds: ts, lifetime: 0, message: '' });
  });

  test('parsePayload rejects invalid UTF-8', () => {
    assert.throws(() => parsePayload(new Uint8Array([0, 1, 2, 3, 4, 0, 0, 0, 0, 0xff, 0x80, 0])));
  });
});

describe('messageCacheKey', () => {
  test('is deterministic, 32 hex chars, and differs for different wire bytes', async () => {
    const a = await messageCacheKey(new Uint8Array([1, 2, 3]));
    assert.equal(a, await messageCacheKey(new Uint8Array([1, 2, 3])));
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.notEqual(a, await messageCacheKey(new Uint8Array([1, 2, 4])));
  });
});

describe('payload error codes', () => {
  test('buildPayload refuses a lifetime that is not offered with BAD_LIFETIME', () => {
    assert.throws(
      () => buildPayload('hi', 0, undefined, { lifetime: 60 }),
      codedError(RangeError, 'BAD_LIFETIME', 'buildPayload: invalid lifetime 60'),
    );
  });

  test('buildPayload refuses a message over the cap with MESSAGE_TOO_LONG', () => {
    assert.throws(
      () => buildPayload('x'.repeat(MAX_MESSAGE_BYTES + 1), 0),
      codedError(Error, 'MESSAGE_TOO_LONG', 'Message too long: 4097 bytes (max 4096).'),
    );
  });

  test('parsePayload refuses a payload with no padding marker with MALFORMED_PAYLOAD', () => {
    assert.throws(
      () => parsePayload(new Uint8Array(32)),
      codedError(Error, 'MALFORMED_PAYLOAD', 'Malformed message payload (padding marker not found).'),
    );
  });
});
