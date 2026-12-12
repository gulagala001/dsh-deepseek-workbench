import test from 'node:test';
import assert from 'node:assert/strict';
import { recordTemporary, recoverOwners } from '../src/client/temporary-ownership.mjs';
import { acquireWindowOwner } from '../src/client/window-owner.mjs';
import { ConversationImport } from '../src/client/conversation-import.mjs';
import { importSeed, normalizeImport } from '../src/import.mjs';

function storage() {
  const rows = new Map();
  let reads = 0;
  return { rows, get reads() { return reads; }, get length() { return rows.size; },
    key: index => [...rows.keys()][index], getItem(key) { reads++; return rows.get(key) ?? null; },
    setItem(key, value) { rows.set(key, value); }, removeItem(key) { rows.delete(key); } };
}
const identity = id => ({ id, url: 'https://chat.deepseek.com/a/chat/s/' + id });

// 452b5eff, 90110bf3, eabacb44. Use only in-memory ownership records.
// No real browser, account, lock or conversation is touched.
test('cleanup observes liveness, confirmation and exact ownership both before and after waiting for the lock', async () => {
  for (let flags = 0; flags < 64; flags++) {
    const store = storage(), removed = [], live = new Set(), owner = 'demo';
    const locked = Boolean(flags & 1), initial = flags & 2 ? identity('example') : null;
    recordTemporary(store, initial, owner, locked);
    const confirmed = flags & 4 ? [{ id: initial?.id ?? null, owner }] : [];
    const locks = { request(_key, options, next) {
      assert.equal(options.ifAvailable, true);
      if (flags & 8) live.add(owner);
      if (flags & 16) recordTemporary(store, initial, owner, !locked);
      return next(flags & 32 ? null : {});
    } };
    const review = await recoverOwners(store, live, locks, confirmed, async row => removed.push(row.id));
    const entered = !(flags & (8 | 16 | 32));
    const approved = Boolean(confirmed.length || initial && locked);
    assert.equal(removed.length, Number(entered && approved && !!initial));
    assert.equal(review.length, Number(entered && !approved));
    assert.equal(store.length, Number(!entered || !approved));
  }
});

test('an updated journal survives a late receipt and a failed removal can be retried', async () => {
  const locks = { request: (_, _options, next) => next({}) };
  for (const failed of [true, false]) {
    const store = storage(), live = new Set();
    for (let i = 0; i < 60; i++) recordTemporary(store, identity('r' + i), 'owner-' + i, true);
    const run = remove => recoverOwners(store, live, locks, [], remove);
    if (failed) {
      await assert.rejects(run(async () => { throw Error('retry'); }), /retry/);
      assert.equal(store.length, 60);
    }
    await run(async row => { if (row.id === 'r0') recordTemporary(store, identity(row.id), row.owner, false); });
    assert.equal(store.length, 1);
    assert(store.reads < 60 * 7);
    const pending = await run(() => assert.fail('a changed record needs review'));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, 'r0');
  }
});

// 87ea906b, 850a4894. Each waiting contributor has its own adapter, even
// when the previous window's cleanup is the trigger for the handoff.
test('every release order mounts at most one adapter, always belonging to the next live contributor', async () => {
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    const surface = {}, key = Symbol(), owners = [], active = new Set();
    for (let id = 0; id < 3; id++) {
      const owner = { id, effect(action) { this.leave = action(); } };
      owners.push(owner);
      await acquireWindowOwner(owner, surface, key, (ctx, cleanup, signal) => {
        assert.equal(ctx.id, id);
        assert.equal(active.size, 0);
        active.add(id);
        cleanup(() => { assert(signal.aborted); active.delete(id); });
      });
    }
    const remaining = new Set([0, 1, 2]);
    for (const index of order) {
      remaining.delete(+index);
      await owners[index].leave(); await owners[index].leave();
      assert.deepEqual([...active], [...remaining].slice(0, 1));
    }
    assert.equal(surface[key], undefined);
  }
});

// ba8aa02f. Any number of lost acknowledgements must reuse the exact request.
test('migration retries never reread a changed page or allocate a replacement request', async () => {
  for (let lost = 0; lost < 8; lost++) {
    const operation = new ConversationImport(), calls = [];
    let reads = 0;
    const read = () => ({ ...identity('example'), messages: [{ role: 'user', text: String(++reads) }] });
    const send = async input => {
      calls.push(structuredClone(input));
      if (calls.length <= lost) throw Error('no receipt');
      return { sessionId: 'new', title: 'fixture', warnings: [] };
    };
    for (let i = 0; i < lost; i++) await assert.rejects(operation.run(read, send), /no receipt/);
    assert.equal((await operation.run(read, send)).sessionId, 'new');
    assert.equal(reads, 1);
    for (const call of calls) assert.deepEqual(call, calls[0]);
  }
});

test('all role sequences retain complete Unicode titles, ordering, step balance and interruption state', () => {
  for (let mask = 0; mask < 128; mask++) {
    const messages = Array.from({ length: 8 }, (_, i) => ({
      role: i && mask & (1 << (i - 1)) ? 'assistant' : 'user', text: String(i) + '😀\n',
    }));
    const title = 'a'.repeat(117 + mask % 5) + '😀 new';
    const raw = { requestId: 'request-id', conversation: { url: identity('sample').url, title, messages } };
    const normalized = normalizeImport(raw);
    assert(normalized.conversation.title.isWellFormed() && normalized.conversation.title.length <= 120);
    assert.deepEqual(normalizeImport(normalized), normalized);
    assert.throws(() => normalizeImport({ ...raw, requestId: 12345678 }));
    const content = messages.map(row => [{ type: 'text', text: row.text }]);
    const log = importSeed(normalized.conversation, 'key', {}, content, 42);
    assert.deepEqual(log.map(e => e.seq), log.map((_, i) => i));
    assert.deepEqual(log.flatMap(e => e.type === 'user/message' ? [e.data.content] : e.type === 'assistant/message' ? [e.data.message.content] : []), content);
    const count = type => log.filter(event => event.type === type).length;
    assert.equal(count('step/start'), count('step/end'));
    assert.equal(count('turn/start'), count('turn/end'));
    assert.equal(count('turn/start'), count('user/message'));
    assert.equal(log.findLast(e => e.type === 'turn/end').data.reason.kind, messages.at(-1).role === 'assistant' ? 'completed' : 'interrupted');
  }
});
