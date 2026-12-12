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
  assert.equal(stream.next, file.indexOf(`line ${first + 150}\n`));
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


// A service over raw bytes, as daemon/logs.rs `read`: lossy UTF-8; while more may come an answer never
// ends inside a sequence; a tail start inside one moves on; `short` cuts answers as the frame budget does.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
function wholeChars(b) {
  for (let back = 1; back <= Math.min(3, b.length); back++) {
    const lead = b[b.length - back];
    if ((lead & 0xc0) === 0x80) continue;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    return need > back && b.length > back ? b.length - back : b.length;
  }
  return b.length;
}
function rawService(state, { short = null } = {}) {
  const calls = [];
  const rpc = async (_, a) => {
    calls.push(a);
    if (a.stream === 'stderr') return { ok: true, result: { offset: 0, next_offset: 0, size: 0, data: '', truncated: false, complete: true } };
    const file = state.file.subarray(0, state.size ?? state.file.length);
    let offset = a.tail_bytes !== undefined ? Math.max(0, file.length - a.tail_bytes) : Math.min(a.offset, file.length);
    let b = file.subarray(offset, offset + Math.min(a.tail_bytes ?? a.max_bytes, 512 * 1024));
    if (a.tail_bytes !== undefined && offset > 0) {
      let skip = 0;
      while (skip < 3 && skip < b.length && (b[skip] & 0xc0) === 0x80) skip++;
      b = b.subarray(skip);
      offset += skip;
    }
    if (short && b.length > 1) b = b.subarray(0, Math.max(1, short(b.length)));
    const finished = state.done !== false;
    const more = !finished || offset + b.length < file.length;
    b = b.subarray(0, more ? wholeChars(b) : b.length);
    const next = offset + b.length;
    const result = { path: 'C:\\logs\\stdout.log', offset, next_offset: next, size: file.length, data: decoder.decode(b), truncated: false, complete: finished && next === file.length };
    return { ok: true, result };
  };
  return { rpc, calls };
}

let seed = 1;
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
// Russian words, escaped (no Cyrillic in the repository): zadacha, pora, karta, sborka, oshibka, fajl, gotovo,
// test, proshyol, zhdyot, Itog, ok, run, ra, ta, 'ta ', SBOJ, quotes, a dash. 'ra' and 'ta ' are E0 A0 and E2 A0 20
// in cp866: one U+FFFD for two and three bytes.
const WORDS = ['\u0437\u0430\u0434\u0430\u0447\u0430', '\u043f\u043e\u0440\u0430', '\u043a\u0430\u0440\u0442\u0430', '\u0441\u0431\u043e\u0440\u043a\u0430', '\u043e\u0448\u0438\u0431\u043a\u0430', '\u0444\u0430\u0439\u043b', '\u0433\u043e\u0442\u043e\u0432\u043e', '\u0442\u0435\u0441\u0442', '\u043f\u0440\u043e\u0448\u0451\u043b', '\u0436\u0434\u0451\u0442', '\u0418\u0442\u043e\u0433', 'ok', 'run', '\u0440\u0430', '\u0442\u0430', '\u0442\u0430 ', '\u0421\u0411\u041e\u0419', '«\u0414\u0430»', '—'];
const words = (min, max) => Array.from({ length: min + random(max - min + 1) }, () => WORDS[random(WORDS.length)]).join(' ');
/** Russian text in a code page of Windows; a character it does not have becomes '?'. */
const encode = (text, page) => Buffer.from([...text].map((c) => {
  const u = c.codePointAt(0);
  if (u < 128) return u;
  if (page === 866 && u >= 0x410 && u <= 0x43f) return u - 0x410 + 0x80;
  if (page === 866 && u >= 0x440 && u <= 0x44f) return u - 0x440 + 0xe0;
  if (page === 1251 && u >= 0x410 && u <= 0x44f) return u - 0x410 + 0xc0;
  return { '\u0451': page === 866 ? 0xf1 : 0xb8, '«': 0xab, '»': 0xbb, '—': 0x97 }[c] ?? 63;
}));
const file = (count, row) => Buffer.concat(Array.from({ length: count }, (_, i) => Buffer.concat([row(i), Buffer.from('\n')])));

/**
 * Whether the texts of `pieces` (an ellipsis in front of a piece that begins inside a line is dropped) are
 * the bytes `row` cut in as many parts, each decoded alone: a line shown as its head and the rest, from a
 * read that began between them. With `head`, they may be a beginning of `row` only.
 */
function pieces(texts, row, head) {
  const go = (i, from) => {
    if (i === texts.length) return head || from === row.length;
    const ends = i === texts.length - 1 && !head ? [row.length] : Array.from({ length: row.length - from + 1 }, (_, n) => from + n);
    return ends.some((end) => clean(decoder.decode(row.subarray(from, end))) === texts[i] && go(i + 1, end));
  };
  return go(0, 0);
}

/**
 * The window against the file: from byte `start` the lines are the file's, one after another, each shown
 * whole or as pieces where reads began; lines are left out only below a notice, if `gap` says so.
 */
function check(stream, bytes, { gap = false } = {}) {
  assert.ok(stream.start >= 0 && stream.start <= bytes.length);
  const rows = [];
  for (let at = stream.start; at < bytes.length; ) {
    const end = bytes.indexOf(0x0a, at);
    const stop = end < 0 ? bytes.length : end;
    rows.push(bytes.subarray(at, stop));
    at = stop + 1;
  }
  const lines = shown(stream, 'NOTICE').filter((l) => l.id !== 'rest');
  const text = (l) => (l.cont ? l.text.slice(1) : l.text);
  let k = 0;
  for (let i = 0; i < lines.length; k++) {
    assert.ok(k < rows.length, `line ${i} of ${lines.length} is past the end of the file`);
    if (lines[i].notice) {
      assert.ok(gap, `a notice where nothing may be left out, line ${i}`);
      while (k < rows.length && !pieces([text(lines[i + 1])], rows[k], false)) k++;
      i++;
      k--;
      continue;
    }
    let m = 1;
    for (; i + m <= lines.length && m <= 4; m++) {
      if (m > 1 && !lines[i + m - 1].cont) m = 5;
      else if (pieces(lines.slice(i, i + m).map(text), rows[k], i + m === lines.length)) break;
    }
    assert.ok(m <= 4 && i + m <= lines.length,
      `line ${i} of ${lines.length}: ${JSON.stringify(lines.slice(i, i + 3))} is not ${JSON.stringify(decoder.decode(rows[k]))} (start ${stream.start})`);
    i += m;
  }
}

/** Shows more until the start of the file; every click moves the start back. */
async function backToStart(journal, bytes, options) {
  const stream = journal.streams.stdout;
  check(stream, bytes, options);
  let clicks = 0;
  while (backRequest(stream)) {
    const before = stream.start;
    await journal.older('stdout');
    assert.ok(stream.start < before, `"show more" did nothing at ${before}`);
    assert.ok(shown(stream).length <= MAX_LINES);
    check(stream, bytes, options);
    clicks++;
  }
  assert.equal(stream.start, 0);
  return clicks;
}

const cases = [
  ['cp866 Russian text', () => file(9000, (i) => encode(`${i} ${words(2, 9)}`, 866))],
  ['cp1251 Russian text', () => file(9000, (i) => encode(`${i} ${words(2, 9)}`, 1251))],
  ['cp866 long lines', () => file(3000, (i) => encode(`${i} ${words(10, 40)}`, 866))],
  ['9000 short lines of cp866', () => file(9000, (i) => encode(`${i} \u0442\u0430`, 866))],
  ['UTF-8 and cp866 in one line', () => file(9000, (i) => Buffer.concat([Buffer.from(`${i} ${words(1, 3)} `), encode(words(1, 3), 866), Buffer.from(' ok')]))],
  ['UTF-8 and cp866 in turn', () => file(9000, (i) => (Math.floor(i / 300) % 2 ? encode(`${i} ${words(2, 9)}`, 866) : Buffer.from(`${i} ${words(2, 9)}`)))],
  ['broken sequences', () => file(9000, (i) => (random(4) ? Buffer.from(`${i} ${words(2, 9)}`) : Buffer.concat([Buffer.from(`${i} x `), Buffer.from([0xe2, 0xbb, 0x20, 0xf0, 0x9f, 0x98]), Buffer.from(' y')])))],
];
for (const [name, make] of cases) {
  for (const s of [1, 2]) {
    test(`exact positions back to the start of the file: ${name}, seed ${s}`, async () => {
      seed = s;
      const bytes = make();
      const short = s === 2 ? (n) => (random(3) ? n : 1 + random(n)) : null;
      const journal = createJournal({ rpc: rawService({ file: bytes }, { short }).rpc, project: 'p', run_id: 'r' });
      await journal.refresh();
      if (!short) assert.equal(journal.streams.stdout.next, bytes.length);
      assert.ok(await backToStart(journal, bytes) > 0);
    });
  }
}

test('exact positions while following a cp866 log that grows', async () => {
  seed = 3;
  const bytes = file(6000, (i) => encode(`${i} ${words(2, 9)}`, 866));
  const state = { file: bytes, size: 1000, done: false };
  const journal = createJournal({ rpc: rawService(state).rpc, project: 'p', run_id: 'r' });
  await journal.refresh();
  while (state.size < bytes.length) {
    state.size = Math.min(bytes.length, state.size + 500 + random(20_000));
    await journal.refresh();
    check(journal.streams.stdout, bytes.subarray(0, journal.streams.stdout.next));
    assert.ok(shown(journal.streams.stdout).length <= MAX_LINES);
  }
  state.done = true;
  await journal.refresh();
  assert.ok(journal.streams.stdout.complete);
  await backToStart(journal, bytes);
});

test('a chunk of more lines than the window with no exact place: its last lines under a notice', async () => {
  const bytes = file(3000, (i) => encode(`${i} \u0442\u0430`, 866));
  const reply = (await rawService({ file: bytes }).rpc('logs', { stream: 'stdout', offset: 0, max_bytes: bytes.length })).result;
  const stream = createStream();
  tail(stream, reply, 1000);
  assert.equal(stream.start, 0);
  assert.equal(stream.lines.length, 1000);
  const list = shown(stream, 'NOTICE');
  assert.equal(list[0].text, 'NOTICE');
  assert.equal(list[1].text, clean(decoder.decode(encode('2000 \u0442\u0430', 866))));
  check(stream, bytes, { gap: true });
  // The same chunk read back: refused without `skip`, then shown the same way.
  const later = createStream();
  const after = (await rawService({ file: Buffer.concat([bytes, Buffer.from('end\n')]) }).rpc('logs', { stream: 'stdout', tail_bytes: 4 })).result;
  tail(later, after, 1000);
  assert.equal(later.start, bytes.length);
  assert.equal(prepend(later, reply, 1000, false), -3000);
  assert.equal(later.start, bytes.length);
  assert.equal(prepend(later, reply, 1000), 1000);
  assert.equal(later.start, 0);
  check(later, Buffer.concat([bytes, Buffer.from('end\n')]), { gap: true });
});

test('the journal reads a smaller chunk rather than leave lines out', async () => {
  seed = 5;
  const bytes = file(9000, (i) => encode(`${i} \u0442\u0430`, 866));
  const { rpc, calls } = rawService({ file: bytes });
  const journal = createJournal({ rpc, project: 'p', run_id: 'r' });
  await journal.refresh();
  assert.equal(journal.streams.stdout.gap, null);
  assert.ok(calls.filter((c) => c.tail_bytes !== undefined).length > 1);
  await backToStart(journal, bytes);
});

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
