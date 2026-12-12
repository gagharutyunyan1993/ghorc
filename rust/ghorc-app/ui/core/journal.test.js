import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  append, backRequest, BACK_BYTES, clean, createJournal, createStream, LINE_MAX, MAX_ERR_LINES, MAX_LINES, prepend, shown, tail,
  sized,
} from './journal.js';

/** A service holding `text` per stream; answers `logs` like the daemon. */
function service(files) {
  const calls = [];
  const rpc = async (_, p) => {
    calls.push(p);
    const file = Buffer.from(files[p.stream] ?? '');
    const offset = p.tail_bytes !== undefined ? Math.max(0, file.length - p.tail_bytes) : p.offset;
    const next = Math.min(file.length, offset + (p.tail_bytes ?? p.max_bytes));
    const result = { offset, next_offset: next, size: file.length, data: file.subarray(offset, next).toString(), truncated: false, complete: false };
    return { ok: true, result };
  };
  return { rpc, calls };
}
const lines = (from, to) => Array.from({ length: to - from }, (_, i) => `line ${from + i}\n`).join('');
const texts = (stream) => shown(stream).map((l) => l.text);

test('control characters, escape sequences and CR are cleaned, a long line is cut with an ellipsis', () => {
  assert.equal(clean('\x1b[31mred\x1b[0m\tx\x07\x00'), 'red\tx');
  assert.equal(clean('10 %\r50 %\r99 %\r'), '99 %');
  assert.equal(clean('\x1b]0;title\x07after\u202e'), 'after');
  const long = clean('a'.repeat(LINE_MAX + 5));
  assert.equal(long.length, LINE_MAX);
  assert.ok(long.endsWith('…'));
});

test('the tail drops the half line it starts in; the unfinished line is shown and then completed', () => {
  const stream = createStream();
  tail(stream, { offset: 100, next_offset: 117, size: 117, data: 'alf\nwhole\r\nunfini', truncated: false, complete: false });
  assert.deepEqual(texts(stream), ['whole', 'unfini']);
  assert.equal(stream.start, 104);
  append(stream, { offset: 117, next_offset: 121, size: 121, data: 'shed', truncated: false, complete: false });
  append(stream, { offset: 121, next_offset: 122, size: 122, data: '\n', truncated: false, complete: true });
  assert.deepEqual(texts(stream), ['whole', 'unfinished']);
  assert.ok(stream.complete);
});

test('the window holds the last lines only, and older ones come back from the right byte', () => {
  const file = lines(0, 5000);
  const stream = createStream();
  tail(stream, { offset: 0, next_offset: file.length, size: file.length, data: file, truncated: false, complete: false }, 100);
  assert.equal(stream.lines.length, 100);
  assert.equal(stream.lines[0].text, 'line 4900');
  assert.equal(stream.start, file.indexOf('line 4900\n'));
  const args = backRequest(stream);
  assert.equal(args.offset + args.max_bytes, stream.start);
  const data = file.slice(args.offset, stream.start);
  const added = prepend(stream, { offset: args.offset, next_offset: stream.start, size: file.length, data, truncated: false }, 150);
  assert.ok(added > 0);
  assert.equal(stream.lines.length, 150);
  const first = Number(stream.lines[0].text.slice(5));
  assert.equal(stream.start, file.indexOf(`line ${first}\n`));
  assert.equal(Number(stream.lines.at(-1).text.slice(5)), first + 149);
  assert.equal(stream.end, file.indexOf(`line ${first + 150}\n`));
  // The ids stay in the order of the lines, so the page can sync by them.
  assert.ok(stream.lines.every((l, i) => i === 0 || l.id > stream.lines[i - 1].id));
});

test('a journal of two streams stays within the limit and follows', async () => {
  const files = { stdout: lines(0, 3000), stderr: lines(0, 900) };
  const { rpc, calls } = service(files);
  let changes = 0;
  const journal = createJournal({ rpc, project: 'p', run_id: 'r', onChange: () => changes++ });
  const total = () => shown(journal.streams.stdout).length + shown(journal.streams.stderr).length;
  await journal.refresh();
  assert.ok(total() <= MAX_LINES);
  assert.ok(journal.streams.stderr.lines.length < MAX_ERR_LINES);
  assert.equal(journal.streams.stdout.lines.at(-1).text, 'line 2999');
  // 5000 lines a read, faster than the window: the oldest go, the newest is there.
  for (let i = 1; i <= 5; i++) {
    files.stdout += lines(3000 + (i - 1) * 5000, 3000 + i * 5000);
    await journal.refresh();
    assert.ok(total() <= MAX_LINES, `after read ${i}: ${total()}`);
    assert.equal(journal.streams.stdout.lines.at(-1).text, `line ${3000 + i * 5000 - 1}`);
  }
  assert.ok(changes >= 6);
  assert.ok(calls.every((c) => c.tail_bytes !== undefined || c.offset !== undefined));
});

test('paused: nothing is read; older lines come on demand; resume returns to the end', async () => {
  const files = { stdout: lines(0, 20_000) };
  const { rpc, calls } = service(files);
  const journal = createJournal({ rpc, project: 'p', run_id: 'r' });
  await journal.refresh();
  const firstShown = journal.streams.stdout.lines[0].text;
  journal.pause();
  const before = calls.length;
  await journal.refresh();
  assert.equal(calls.length, before);
  await journal.older('stdout');
  assert.equal(journal.follow, false);
  assert.ok(Number(journal.streams.stdout.lines[0].text.slice(5)) < Number(firstShown.slice(5)));
  assert.ok(journal.streams.stdout.lines.length <= MAX_LINES);
  assert.ok(calls.at(-1).max_bytes <= BACK_BYTES);
  await journal.resume();
  assert.equal(journal.streams.stdout.lines.at(-1).text, 'line 19999');
});

test('a progress bar that never ends a line stays small', () => {
  const stream = createStream();
  tail(stream, { offset: 0, next_offset: 0, size: 0, data: '', truncated: false, complete: false });
  for (let i = 0; i < 100; i++) {
    const data = `\r${'#'.repeat(500)} ${i}`;
    append(stream, { offset: 0, next_offset: 0, size: 0, data, truncated: false, complete: false });
  }
  assert.ok(stream.rest.length <= 4 * LINE_MAX + 600);
  assert.equal(shown(stream).length, 1);
  assert.ok(shown(stream)[0].text.endsWith(' 99'));
});

test('a running task takes the sizes of its log from the reads', () => {
  const run = { run_id: 'a', log: { stdout_bytes: 0, stderr_bytes: 9, truncated: false } };
  const journal = { streams: { stdout: { size: 4_000 }, stderr: { size: 0 } } };
  assert.equal(sized(run, null), run);
  assert.deepEqual(sized(run, journal).log, { stdout_bytes: 4_000, stderr_bytes: 9, truncated: false });
});


/** A service over raw bytes, as daemon/logs.rs: lossy UTF-8, never ends inside a sequence. */
function rawService(file, max = 64 * 1024) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const wholeChars = (b) => {
    for (let back = 1; back <= Math.min(3, b.length); back++) {
      const lead = b[b.length - back];
      if ((lead & 0xc0) === 0x80) continue;
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      return need > back && b.length > back ? b.length - back : b.length;
    }
    return b.length;
  };
  return async (_, a) => {
    if (a.stream === 'stderr') return { ok: true, result: { offset: 0, next_offset: 0, size: 0, data: '', truncated: false, complete: true } };
    let offset = a.tail_bytes !== undefined ? Math.max(0, file.length - a.tail_bytes) : Math.min(a.offset, file.length);
    let b = file.subarray(offset, offset + (a.tail_bytes ?? Math.min(a.max_bytes, max)));
    if (a.tail_bytes !== undefined && offset > 0) {
      let skip = 0;
      while (skip < 3 && (b[skip] & 0xc0) === 0x80) skip++;
      b = b.subarray(skip);
      offset += skip;
    }
    b = b.subarray(0, offset + b.length < file.length ? wholeChars(b) : b.length);
    const result = { offset, next_offset: offset + b.length, size: file.length, data: decoder.decode(b), truncated: false, complete: false };
    return { ok: true, result };
  };
}

/** `count` lines `NNNNN <body>` of raw bytes, and where each begins. */
function rawLines(count, body) {
  const rows = [];
  const at = [];
  let n = 0;
  for (let i = 0; i < count; i++) {
    const row = Buffer.concat([Buffer.from(`${String(i).padStart(5, '0')} `), body, Buffer.from('\n')]);
    at.push(n);
    n += row.length;
    rows.push(row);
  }
  return { file: Buffer.concat(rows), at };
}

for (const [name, count, body] of [
  ['cp866 output', 6000, Buffer.alloc(40, 0xe0)],
  ['9000 short lines of cp866', 9000, Buffer.alloc(8, 0xe0)],
  // cp1251 text with the closing quote after a letter: E2 BB is one U+FFFD for two bytes.
  ['cp1251 output with quotes', 6000, Buffer.from([0xab, 0xef, 0xf0, 0xe8, 0xe2, 0xbb, 0x20, 0xe2, 0xbb, 0x31])],
]) {
  test(`positions come from the replies of the service: ${name}`, async () => {
    const { file, at } = rawLines(count, body);
    const journal = createJournal({ rpc: rawService(file), project: 'p', run_id: 'r' });
    await journal.refresh();
    const stream = journal.streams.stdout;
    const numbers = () => shown(stream).map((l) => Number(l.text.slice(0, 5)));
    const check = () => {
      const n = numbers();
      assert.ok(n.every((v, i) => i === 0 || v === n[i - 1] + 1), `a hole or a repeat: ${n.slice(0, 3)}`);
      assert.ok(stream.start <= stream.end && stream.end <= file.length, `${stream.start} ${stream.end}`);
      assert.equal(stream.start, at[n[0]]);
    };
    assert.equal(stream.end, file.length);
    check();
    for (let i = 0; i < 20 && backRequest(stream); i++) {
      const first = numbers()[0];
      await journal.older('stdout');
      assert.ok(numbers()[0] < first, `"show more" did nothing at ${stream.start}`);
      check();
    }
    assert.equal(numbers()[0], 0);
    assert.equal(stream.start, 0);
  });
}

test('a click on "show more" while a read is on its way is not lost', async () => {
  const files = { stdout: lines(0, 20_000) };
  const { rpc, calls } = service(files);
  let release;
  let gate = null;
  const slow = async (m, p) => {
    if (gate) await gate;
    return rpc(m, p);
  };
  const journal = createJournal({ rpc: slow, project: 'p', run_id: 'r' });
  await journal.refresh();
  files.stdout += lines(20_000, 20_010);
  gate = new Promise((resolve) => (release = resolve));
  const reading = journal.refresh();
  const first = Number(journal.streams.stdout.lines[0].text.slice(5));
  const click = journal.older('stdout');
  release();
  await Promise.all([reading, click]);
  assert.ok(calls.at(-1).max_bytes > 0, 'no read back');
  assert.ok(Number(journal.streams.stdout.lines[0].text.slice(5)) < first);
});
