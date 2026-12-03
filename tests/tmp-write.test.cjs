'use strict';
// tmp.cjs atomicWrite (X18): the rename onto a busy file is retried on EPERM, EBUSY and EACCES with the contract delays.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmp = require('../scripts/lib/tmp.cjs');
const c = require('../scripts/lib/hosts/contract.cjs');

function scratch() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ghorc-tmpwrite-'));
  return { d, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

// Makes fs.renameSync fail `n` times with `code`, then work. Returns { calls, restore }.
function failRenames(n, code) {
  const real = fs.renameSync;
  const state = { calls: 0 };
  fs.renameSync = (a, b) => {
    state.calls++;
    if (state.calls <= n) throw Object.assign(new Error(`${code}: rename`), { code });
    return real(a, b);
  };
  state.restore = () => {
    fs.renameSync = real;
  };
  return state;
}

test('tmp-write: eperm: a rename that fails twice with EPERM is retried and the write lands', () => {
  const s = scratch();
  const f = path.join(s.d, 'a.json');
  const fail = failRenames(2, 'EPERM');
  try {
    const t0 = Date.now();
    tmp.atomicWrite(f, 'one');
    assert.equal(fail.calls, 3);
    assert.ok(Date.now() - t0 >= 25, 'it waited the first two delays (10 + 20 ms) at least roughly');
  } finally {
    fail.restore();
  }
  assert.equal(fs.readFileSync(f, 'utf8'), 'one');
  assert.deepEqual(fs.readdirSync(s.d), ['a.json'], 'no temp file is left');
  s.done();
});

test('tmp-write: EBUSY and EACCES are retried too', () => {
  for (const code of ['EBUSY', 'EACCES']) {
    const s = scratch();
    const f = path.join(s.d, 'b.json');
    const fail = failRenames(1, code);
    try {
      tmp.atomicWrite(f, code);
    } finally {
      fail.restore();
    }
    assert.equal(fs.readFileSync(f, 'utf8'), code);
    assert.equal(fail.calls, 2);
    s.done();
  }
});

test('tmp-write: five failures are retried, the sixth attempt lands', () => {
  const s = scratch();
  const f = path.join(s.d, 'c.json');
  const fail = failRenames(c.TIMING.renameRetryMs.length, 'EPERM');
  try {
    const t0 = Date.now();
    tmp.atomicWrite(f, 'late');
    assert.ok(Date.now() - t0 >= 250, 'all five delays (310 ms in all) were slept, allowing timer slack');
  } finally {
    fail.restore();
  }
  assert.equal(fail.calls, 6);
  assert.equal(fs.readFileSync(f, 'utf8'), 'late');
  s.done();
});

test('tmp-write: a rename that never succeeds throws the last error after six attempts and leaves no temp file', () => {
  const s = scratch();
  const f = path.join(s.d, 'd.json');
  fs.writeFileSync(f, 'old');
  const fail = failRenames(99, 'EPERM');
  try {
    assert.throws(() => tmp.atomicWrite(f, 'new'), (e) => e.code === 'EPERM');
  } finally {
    fail.restore();
  }
  assert.equal(fail.calls, 6);
  assert.equal(fs.readFileSync(f, 'utf8'), 'old', 'the old content stays');
  assert.deepEqual(fs.readdirSync(s.d), ['d.json']);
  s.done();
});

test('tmp-write: any other error code is not retried', () => {
  const s = scratch();
  const f = path.join(s.d, 'e.json');
  const fail = failRenames(99, 'ENOSPC');
  try {
    assert.throws(() => tmp.atomicWrite(f, 'x'), (e) => e.code === 'ENOSPC');
  } finally {
    fail.restore();
  }
  assert.equal(fail.calls, 1);
  s.done();
});

test('tmp-write: a plain write takes one rename and replaces the file', () => {
  const s = scratch();
  const f = path.join(s.d, 'f.json');
  fs.writeFileSync(f, 'old');
  const fail = failRenames(0, 'EPERM');
  try {
    tmp.atomicWrite(f, 'new');
  } finally {
    fail.restore();
  }
  assert.equal(fail.calls, 1);
  assert.equal(fs.readFileSync(f, 'utf8'), 'new');
  s.done();
});

test('tmp-write: the retry codes and delays are the contract ones', () => {
  assert.deepEqual(c.RENAME_RETRY_CODES, ['EPERM', 'EBUSY', 'EACCES']);
  assert.deepEqual(c.TIMING.renameRetryMs, [10, 20, 40, 80, 160]);
});
