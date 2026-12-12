import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { OddsSnapshot } from '../models/OddsSnapshot.js';
import { getMatchFrames } from './match.controller.js';

/**
 * Needs a MongoDB; skipped cleanly without one.
 *   mongod --dbpath /tmp/x --port 27018
 */
const URI = process.env.MONGO_TEST_URI ?? 'mongodb://127.0.0.1:27018/match_frames_test';
let available = false;

function fakeRes() {
  const out: { code: number; body: any } = { code: 200, body: undefined };
  const res: any = {
    status(c: number) { out.code = c; return res; },
    json(b: any) { out.body = b; return res; },
  };
  return { res, out };
}
const fakeReq = (params: any = {}, query: any = {}) => ({ params, query }) as any;

async function frames(matchId: string, query: any = {}) {
  const { res, out } = fakeRes();
  await getMatchFrames(fakeReq({ id: matchId }, query), res);
  return out;
}

const seed = (matchId: string, from: number, to: number) =>
  OddsSnapshot.insertMany(
    Array.from({ length: to - from + 1 }, (_, i) => ({
      matchId,
      sequenceId: from + i,
      signature: `sig${from + i}`,
      capturedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, from + i)),
      teamA: { odds: [1.5, 1.52], pricing: [100, 200] },
      teamB: { odds: [2.6, 2.64], pricing: [300, 400] },
    }))
  );

before(async () => {
  try {
    await mongoose.connect(URI, { serverSelectionTimeoutMS: 1500 });
    available = true;
  } catch {
    available = false;
  }
});

after(async () => {
  if (!available) return;
  await OddsSnapshot.deleteMany({});
  await mongoose.disconnect();
});

beforeEach(async () => {
  if (available) await OddsSnapshot.deleteMany({});
});

describe('getMatchFrames', () => {
  it('returns the newest frames first with a cursor to the next batch', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 120);

    const out = await frames('m1', { limit: '50' });

    assert.equal(out.code, 200);
    assert.equal(out.body.items.length, 50);
    assert.equal(out.body.items[0].sequenceId, 120);
    assert.equal(out.body.items[49].sequenceId, 71);
    assert.equal(out.body.hasMore, true);
    assert.equal(out.body.nextCursor, 71);
  });

  it('walks every frame exactly once, even as new ones arrive mid-scroll', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 120);

    const seen: number[] = [];
    let cursor: number | null = null;
    let first = true;
    for (;;) {
      const out = await frames('m1', { limit: '50', ...(cursor != null ? { before: String(cursor) } : {}) });
      seen.push(...out.body.items.map((f: any) => f.sequenceId));
      // A live match keeps capturing between batches; offset paging would
      // shift and repeat rows here, a cursor does not.
      if (first) { await seed('m1', 121, 130); first = false; }
      if (!out.body.hasMore) {
        assert.equal(out.body.nextCursor, null);
        break;
      }
      cursor = out.body.nextCursor;
    }

    assert.deepEqual(seen, Array.from({ length: 120 }, (_, i) => 120 - i));
  });

  it('only returns frames of the requested match', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 3);
    await seed('m2', 1, 5);

    const out = await frames('m1');

    assert.deepEqual(out.body.items.map((f: any) => f.sequenceId), [3, 2, 1]);
    assert.equal(out.body.hasMore, false);
  });

  it('narrows to a capture-time window and pages within it', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 120); // frame N captured at second N
    const at = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();
    const window = { from: at(31), to: at(90), limit: '25' };

    const first = await frames('m1', window);
    assert.equal(first.body.total, 60);
    assert.equal(first.body.items[0].sequenceId, 90);
    // Bounds describe the whole match, not the window, so the picker can range over all of it.
    assert.equal(new Date(first.body.bounds.first).toISOString(), at(1));
    assert.equal(new Date(first.body.bounds.last).toISOString(), at(120));

    const seen: number[] = first.body.items.map((f: any) => f.sequenceId);
    let cursor = first.body.nextCursor;
    while (cursor != null) {
      const next = await frames('m1', { ...window, before: String(cursor) });
      assert.equal(next.body.total, undefined); // only the first page counts
      seen.push(...next.body.items.map((f: any) => f.sequenceId));
      cursor = next.body.nextCursor;
    }
    assert.deepEqual(seen, Array.from({ length: 60 }, (_, i) => 90 - i));
  });

  it('returns an empty list for a window with no captures', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 10);

    const out = await frames('m1', { from: '2027-01-01T00:00:00Z', to: '2027-01-01T01:00:00Z' });

    assert.equal(out.code, 200);
    assert.deepEqual(out.body.items, []);
    assert.equal(out.body.total, 0);
    assert.equal(out.body.hasMore, false);
  });

  it('caps the batch size and ignores junk input', async (t) => {
    if (!available) return t.skip(`no MongoDB at ${URI}`);
    await seed('m1', 1, 250);

    const big = await frames('m1', { limit: '10000' });
    assert.equal(big.body.items.length, 200);

    const junk = await frames('m1', { limit: 'abc', before: 'xyz' });
    assert.equal(junk.code, 200);
    assert.equal(junk.body.items.length, 50);
    assert.equal(junk.body.items[0].sequenceId, 250);
  });
});
