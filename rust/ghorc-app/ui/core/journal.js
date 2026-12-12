// The tail of a run's output (protocol `logs`): cleaned lines in a window of bounded size, read forward
// while following and backward on demand. No DOM.
//
// Positions. The service decodes the bytes lossily: a sequence that is not UTF-8 (cp866, cp1251) comes as
// one U+FFFD for one to three bytes, so a text holding a U+FFFD does not tell its bytes. Every position kept
// here is exact: an `offset` or `next_offset` of a reply, or one of them moved by the TextEncoder length of
// a text with no U+FFFD. A line whose start is not known so has `start: null`; the window is cut only at a
// known place, and where a read began inside a line, that piece is shown with an ellipsis in front.

export const MAX_LINES = 2000;
/** The most of `MAX_LINES` that stderr takes. */
export const MAX_ERR_LINES = 500;
export const LINE_MAX = 1000;
export const TAIL_BYTES = 64 * 1024;
export const NEXT_BYTES = 128 * 1024;
export const BACK_BYTES = 64 * 1024;
/** While stderr is empty it is asked about once in this many reads. */
const QUIET_READS = 4;
/** Reads, each smaller, tried before the lines of a chunk too long to cut are left out behind a notice. */
const TRIES = 4;

// Escape sequences of a terminal: colours and cursor moves, window titles, two-byte ones.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])/g;
// Control characters but the tab, and the marks that turn the direction of the text around.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const BAD = '\ufffd';
const encoder = new TextEncoder();
const byteLength = (text) => encoder.encode(text).length;

/**
 * The lines of a chunk `data` of bytes `offset..next`, split at '\n' (the last one not ended), and where
 * each begins: the first at `offset`; another when the text of the chunk before it, or from it to the end,
 * has no U+FFFD; else `null`.
 */
export function split(data, offset, next) {
  const parts = data.split('\n');
  const at = parts.map(() => null);
  at[0] = offset;
  const firstBad = parts.findIndex((p) => p.includes(BAD));
  const lastBad = parts.findLastIndex((p) => p.includes(BAD));
  let pos = offset;
  for (let i = 1; i < parts.length && (firstBad < 0 || i <= firstBad); i++) {
    pos += byteLength(parts[i - 1]) + 1;
    at[i] = pos;
  }
  pos = next + 1;
  for (let i = parts.length - 1; i > Math.max(lastBad, 0); i--) {
    pos -= byteLength(parts[i]) + 1;
    at[i] = pos;
  }
  return { parts, at };
}

/** What a CR leaves on the line: the text written last. */
function lastWritten(raw) {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === '\r') end--;
  return raw.slice(raw.lastIndexOf('\r', end - 1) + 1, end);
}

/** One line as the panel shows it. */
export function clean(raw) {
  const text = lastWritten(raw).replace(ANSI, '').replace(CONTROL, '');
  if (text.length <= LINE_MAX) return text;
  return `${text.slice(0, LINE_MAX - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/**
 * A line: `start` is its first byte or `null`; `cont`: it begins inside a line of the file. `cuts` are the
 * places inside it where a read began, `{ pos, at }` (the byte, the index in `raw`): exact too.
 */
function make(id, raw, start, cont, cuts) {
  const line = { id, text: (cont ? '…' : '') + clean(raw), start, cont };
  return cuts.length ? Object.assign(line, { raw, cuts }) : line;
}

/** The part of `line` from its first cut on. */
function piece({ id, raw, cuts }) {
  const { pos, at } = cuts[0];
  const rest = raw.slice(at);
  return make(id, rest, pos, true, cuts.slice(1).map((c) => ({ pos: c.pos, at: c.at - at })));
}

/** `lines` from the first exact place at index `from` or later, or `null` if there is none. */
function cutFrom(lines, from) {
  for (let j = from; j < lines.length; j++) {
    if (lines[j].start != null) return lines.slice(j);
    if (lines[j].cuts) return [piece(lines[j]), ...lines.slice(j + 1)];
  }
  return null;
}

/**
 * One stream: `lines` are the lines shown, `rest` the line not ended yet (from `restStart`). `start` is the
 * first byte of the window; `gap`: the id of the line above which lines were left out (a notice shows the
 * place). The `id` of a line grows downwards and never repeats.
 */
export function createStream() {
  return {
    lines: [], rest: '', restStart: 0, restCont: false, restCuts: [], start: 0, gap: null, path: '', next: 0, size: 0,
    loaded: false, behind: false, truncated: false, complete: false, newest: 0, oldest: 0,
  };
}

function note(stream, reply) {
  stream.size = reply.size;
  stream.truncated = reply.truncated;
  if (reply.path) stream.path = reply.path;
}

/**
 * Drops the oldest lines over `limit`, at the first exact place. With none, the start stays and the lines
 * between it and the window are left out behind a notice: the only hole there is, a chunk of more lines than
 * the window that cannot be cut.
 */
export function trim(stream, limit) {
  const over = stream.lines.length - limit;
  if (over > 0) {
    const kept = cutFrom(stream.lines, over);
    if (kept) {
      stream.lines = kept;
      stream.gap = null;
    } else if (stream.rest && (stream.restStart != null || stream.restCuts.length)) {
      stream.lines = [];
      stream.gap = null;
      if (stream.restStart == null) {
        const [{ pos, at }, ...cuts] = stream.restCuts;
        Object.assign(stream, { rest: stream.rest.slice(at), restStart: pos, restCont: true, restCuts: cuts.map((c) => ({ pos: c.pos, at: c.at - at })) });
      }
    } else {
      stream.lines.splice(0, over);
      stream.gap = stream.lines[0].id;
    }
  }
  if (stream.gap == null) stream.start = stream.lines[0]?.start ?? stream.restStart ?? stream.start;
}

/** A reply to a read at `next`. */
export function append(stream, reply, limit = MAX_LINES) {
  const { parts, at } = split(reply.data, reply.offset, reply.next_offset);
  if (!stream.rest) {
    stream.restStart = reply.offset;
    stream.restCuts = [];
  } else if (reply.data) stream.restCuts.push({ pos: reply.offset, at: stream.rest.length });
  const last = parts.length - 1;
  if (last > 0) {
    stream.lines.push(make(++stream.newest, stream.rest + parts[0], stream.restStart, stream.restCont, stream.restCuts));
    for (let i = 1; i < last; i++) stream.lines.push(make(++stream.newest, parts[i], at[i], false, []));
    Object.assign(stream, { rest: parts[last], restStart: at[last], restCont: false, restCuts: [] });
  } else stream.rest += parts[0];
  // A line that never ends (a progress bar of CRs) must not grow without bound.
  if (stream.rest.length > 4 * LINE_MAX) {
    const { rest } = stream;
    if (lastWritten(rest).length > 4 * LINE_MAX) {
      stream.lines.push(make(++stream.newest, rest, stream.restStart, stream.restCont, stream.restCuts));
      Object.assign(stream, { rest: '', restStart: reply.next_offset, restCont: true, restCuts: [] });
    } else {
      // Only what the last CR left is kept; the line still begins where it began.
      let end = rest.length;
      while (rest[end - 1] === '\r') end--;
      const k = rest.lastIndexOf('\r', end - 1) + 1;
      stream.rest = rest.slice(k);
      stream.restCuts = stream.restCuts.map((c) => ({ pos: c.pos, at: Math.max(0, c.at - k) }));
    }
  }
  trim(stream, limit);
  note(stream, reply);
  stream.next = reply.next_offset;
  stream.behind = reply.size - reply.next_offset > NEXT_BYTES;
  stream.complete = reply.complete;
}

/** A read that began inside a line: that piece goes if the line after it has an exact start (it is read again with the chunk above). */
function dropPiece(lines, after) {
  if (lines[0]?.cont && after != null) lines.shift();
}

/** A reply to `tail_bytes`: the stream starts over. */
export function tail(stream, reply, limit = MAX_LINES) {
  Object.assign(stream, {
    lines: [], rest: '', restStart: reply.offset, restCont: reply.offset > 0, restCuts: [], gap: null, start: reply.offset, loaded: true,
  });
  append(stream, reply, Infinity);
  const { lines } = stream;
  dropPiece(lines, lines.length > 1 ? lines[1].start : stream.rest ? stream.restStart : null);
  trim(stream, limit);
}

/** The arguments of the read before the first line shown, or `null` at the start of the file. */
export function backRequest(stream) {
  if (!stream.loaded || stream.start <= 0) return null;
  const offset = Math.max(0, stream.start - BACK_BYTES);
  return { offset, max_bytes: stream.start - offset };
}

/**
 * `replies`: reads of the bytes above the window, in order, without a hole, ending at its start. Older lines
 * go on top, the newest go to keep the limit. Returns the number of lines added; a chunk of more lines than
 * the limit returns minus that number and changes nothing, unless `skip`: then it is cut at the first exact
 * place that leaves no more than the limit, and with none its last lines are shown below the notice.
 */
export function prepend(stream, replies, limit = MAX_LINES, skip = true) {
  replies = [replies].flat();
  const old = stream.start;
  const first = replies[0];
  const back = { ...createStream(), restStart: first.offset, restCont: first.offset > 0, start: first.offset };
  for (const reply of replies) append(back, reply, Infinity);
  // The head of the first line shown, when the window begins inside a line.
  if (back.rest) back.lines.push(make(++back.newest, back.rest, back.restStart, back.restCont, back.restCuts));
  let lines = back.lines;
  dropPiece(lines, lines.length > 1 ? lines[1].start : null);
  let gap = false;
  if (lines.length > limit) {
    // A smaller read is better than a cut near the end, which would move the start back by a few bytes.
    if (!skip) return -lines.length;
    const kept = cutFrom(lines, lines.length - limit);
    if (kept) lines = kept;
    else gap = true;
  }
  const top = lines[0].start;
  if (gap) lines = lines.slice(-limit);
  lines = lines.map((line, i) => ({ ...line, id: stream.oldest - lines.length + i }));
  // The newest lines go down to an exact start: the end of the window stays exact.
  const room = limit - lines.length;
  if (stream.lines.length > room) {
    let k = room;
    while (k > 0 && stream.lines[k].start == null) k--;
    const end = k ? stream.lines[k].start : old;
    stream.lines.length = k;
    Object.assign(stream, { rest: '', restStart: end, restCont: false, restCuts: [], next: end, complete: false });
    if (stream.gap != null && !stream.lines.some((l) => l.id >= stream.gap)) stream.gap = null;
  }
  stream.lines.unshift(...lines);
  stream.oldest -= lines.length;
  if (gap) stream.gap = lines[0].id;
  stream.start = top;
  note(stream, replies.at(-1));
  return lines.length;
}

/** The service writes the log sizes of a run at its end only: while it runs, the reads know them. */
export function sized(run, journal) {
  if (!journal) return run;
  const size = (name) => Math.max(run.log?.[`${name}_bytes`] ?? 0, journal.streams[name].size);
  return { ...run, log: { ...run.log, stdout_bytes: size('stdout'), stderr_bytes: size('stderr') } };
}

/**
 * The lines to show, the unfinished one last (its `id` is `'rest'`); `notice` stands where lines were left
 * out.
 */
export function shown(stream, notice = '') {
  const list = [...stream.lines];
  if (stream.gap != null) {
    const at = list.findIndex((l) => l.id >= stream.gap);
    list.splice(at < 0 ? list.length : at, 0, { id: stream.gap - 0.5, text: notice, notice: true });
  }
  const text = stream.rest ? clean(stream.rest) : '';
  if (text) list.push({ id: 'rest', text: (stream.restCont ? '…' : '') + text });
  return list;
}

export function createJournal({ rpc, project, run_id, onChange = () => {} }) {
  const streams = { stdout: createStream(), stderr: createStream() };
  let follow = true;
  let running = null;
  let reads = 0;
  let failed = false;

  // Room for the notice and the unfinished line of each stream is left in the total.
  const limit = (name) =>
    name === 'stderr' ? MAX_ERR_LINES - 2 : MAX_LINES - 4 - streams.stderr.lines.length;

  async function ask(name, args) {
    const frame = await rpc('logs', { project, run_id, stream: name, ...args }).catch(() => null);
    failed = !frame?.ok;
    return frame?.ok ? frame.result : null;
  }

  const copy = (stream) => ({ ...stream, lines: [...stream.lines], restCuts: [...stream.restCuts] });
  const count = (reply) => reply.data.split('\n').length;
  /** A read of `bytes` gave `lines` lines, too many: the size that should give about `limit`. */
  const smaller = (bytes, lines, limit) => Math.max(1, Math.floor((bytes * limit * 0.8) / lines));

  async function read(name) {
    const stream = streams[name];
    if (stream.complete) return false;
    if (stream.loaded && !stream.behind) {
      const reply = await ask(name, { offset: stream.next, max_bytes: NEXT_BYTES });
      // The owner may have scrolled away while the answer was on its way.
      if (!reply || !follow) return false;
      const next = copy(stream);
      append(next, reply, limit(name));
      // So many new lines that the window could not be cut exactly: it starts over at the end instead.
      if (next.gap == null || stream.gap != null) {
        const before = `${stream.newest} ${stream.rest.length} ${stream.complete}`;
        Object.assign(stream, next);
        return before !== `${stream.newest} ${stream.rest.length} ${stream.complete}`;
      }
    }
    let want = TAIL_BYTES;
    for (let tries = 1; ; tries++) {
      const reply = await ask(name, { tail_bytes: want });
      if (!reply || !follow) return false;
      const lines = count(reply);
      if (lines > limit(name) && reply.offset > 0 && tries < TRIES) {
        want = smaller(reply.next_offset - reply.offset, lines, limit(name));
        continue;
      }
      const next = copy(stream);
      tail(next, reply, limit(name));
      if (next.gap == null || tries === TRIES) {
        Object.assign(stream, next);
        return true;
      }
      want = smaller(reply.next_offset - reply.offset, count(reply), limit(name));
    }
  }

  /** The bytes `from..to`: a short answer is read on from where it ended, so there is no hole. */
  async function readBack(name, from, to) {
    const replies = [];
    for (let at = from; at < to; ) {
      const reply = await ask(name, { offset: at, max_bytes: to - at });
      if (!reply || reply.offset !== at || reply.next_offset <= at || reply.next_offset > to) return null;
      replies.push(reply);
      at = reply.next_offset;
    }
    return replies;
  }

  function once(job) {
    if (running) return running;
    running = (async () => {
      try {
        if (await job()) onChange();
      } finally {
        running = null;
      }
    })();
    return running;
  }

  const refresh = () =>
    once(async () => {
      if (!follow) return false;
      const was = failed;
      const quiet = streams.stderr.loaded && !streams.stderr.lines.length && !streams.stderr.rest;
      let changed = false;
      if (!quiet || reads % QUIET_READS === 0) changed = await read('stderr');
      reads++;
      trim(streams.stdout, limit('stdout'));
      changed = (await read('stdout')) || changed;
      return changed || was !== failed;
    });

  return {
    streams,
    refresh,
    get follow() {
      return follow;
    },
    get failed() {
      return failed;
    },
    pause() {
      if (!follow) return;
      follow = false;
      onChange();
    },
    resume() {
      follow = true;
      for (const stream of Object.values(streams)) {
        stream.behind = true;
        stream.complete = false;
      }
      onChange();
      return refresh();
    },
    async older(name) {
      follow = false;
      onChange();
      // A click while a read is on its way waits for it rather than being lost.
      while (running) await running.catch(() => {});
      return once(async () => {
        const stream = streams[name];
        const args = backRequest(stream);
        if (!args) return false;
        const end = args.offset + args.max_bytes;
        let want = args.max_bytes;
        for (let tries = 1; ; tries++) {
          const replies = await readBack(name, end - want, end);
          if (!replies) return true;
          const added = prepend(stream, replies, limit(name), tries === TRIES);
          if (added >= 0) return added > 0;
          want = smaller(want, -added, limit(name));
        }
      });
    },
  };
}
