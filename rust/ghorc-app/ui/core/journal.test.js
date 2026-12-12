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

