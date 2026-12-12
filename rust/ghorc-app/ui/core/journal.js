// The tail of a run's output (protocol `logs`): cleaned lines in a window of bounded size, read forward
// while following and backward on demand. No DOM.

export const MAX_LINES = 2000;
/** The most of `MAX_LINES` that stderr takes. */
export const MAX_ERR_LINES = 500;
export const LINE_MAX = 1000;
export const TAIL_BYTES = 64 * 1024;
export const NEXT_BYTES = 128 * 1024;
export const BACK_BYTES = 64 * 1024;
/** While stderr is empty it is asked about once in this many reads. */
const QUIET_READS = 4;

// Escape sequences of a terminal: colours and cursor moves, window titles, two-byte ones.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])/g;
// Control characters but the tab, and the marks that turn the direction of the text around.
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const encoder = new TextEncoder();
const bytes = (text) => encoder.encode(text).length;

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
 * One stream: `lines` are whole lines starting at byte `start` and ending at `end`; `rest` is the line
 * not ended yet. The `id` of a line grows downwards and never repeats.
 */
export function createStream() {
  return { lines: [], rest: '', start: 0, end: 0, next: 0, size: 0, loaded: false, behind: false, truncated: false, complete: false, newest: 0, oldest: 0 };
}

function note(stream, reply) {
  stream.size = reply.size;
  stream.truncated = reply.truncated;
}

/** Drops the oldest lines over `limit`. */
export function trim(stream, limit) {
  const over = stream.lines.length - limit;
  if (over <= 0) return;
  for (const line of stream.lines.splice(0, over)) stream.start += line.bytes;
}

function push(stream, raws, limit) {
  // Lines that would be dropped at once are only counted.
  const skip = Math.max(0, raws.length - limit);
  if (skip) {
    for (const line of stream.lines) stream.start += line.bytes;
    stream.lines = [];
    for (let i = 0; i < skip; i++) {
      const n = bytes(raws[i]) + 1;
      stream.start += n;
      stream.end += n;
    }
  }
  for (let i = skip; i < raws.length; i++) {
    const n = bytes(raws[i]) + 1;
    stream.lines.push({ id: ++stream.newest, text: clean(raws[i]), bytes: n });
    stream.end += n;
  }
  trim(stream, limit);
}

/** The whole chunk `data` at byte `from`, less the line it begins in the middle of. */
function whole(data, from) {
  const cut = from > 0 ? data.indexOf('\n') : -1;
  // A line longer than the chunk is shown from where the chunk starts.
  if (cut < 0 || cut === data.length - 1) return { data, start: from };
  return { data: data.slice(cut + 1), start: from + bytes(data.slice(0, cut + 1)) };
}

/** A reply to `tail_bytes`: the stream starts over. */
export function tail(stream, reply, limit = MAX_LINES) {
  const { data, start } = whole(reply.data, reply.offset);
  stream.lines = [];
  stream.rest = '';
  stream.start = start;
  stream.end = start;
  stream.loaded = true;
  append(stream, { ...reply, data }, limit);
}

/** A reply to a read at `next`. */
export function append(stream, reply, limit = MAX_LINES) {
  const parts = (stream.rest + reply.data).split('\n');
  stream.rest = parts.pop();
  push(stream, parts, limit);
  // A line that never ends (a progress bar of CRs) must not grow without bound.
  if (stream.rest.length > 4 * LINE_MAX) {
    const written = lastWritten(stream.rest);
    if (written.length > 4 * LINE_MAX) {
      push(stream, [stream.rest], limit);
      stream.end -= 1;
      stream.rest = '';
    } else {
      stream.end += bytes(stream.rest) - bytes(written);
      stream.rest = written;
    }
  }
  note(stream, reply);
  stream.next = reply.next_offset;
  stream.behind = reply.size - reply.next_offset > NEXT_BYTES;
  stream.complete = reply.complete;
}

/** The arguments of the read before the first line shown, or `null` at the start of the file. */
export function backRequest(stream) {
  if (!stream.loaded || stream.start <= 0) return null;
  const offset = Math.max(0, stream.start - BACK_BYTES);
  return { offset, max_bytes: stream.start - offset };
}

/** A reply to `backRequest`: older lines on top, the newest go to keep the limit. */
export function prepend(stream, reply, limit = MAX_LINES) {
  // A short answer would leave a hole above the first line.
  if (reply.next_offset !== stream.start) return 0;
  const { data, start } = whole(reply.data, reply.offset);
  const parts = data.split('\n');
  if (parts.at(-1) === '') parts.pop();
  const older = parts.slice(-limit);
  const lines = older.map((raw, i) => ({ id: stream.oldest - older.length + i, text: clean(raw), bytes: bytes(raw) + 1 }));
  stream.oldest -= older.length;
  stream.lines.unshift(...lines);
  stream.start = start;
  if (parts.length > older.length) {
    for (const raw of parts.slice(0, parts.length - older.length)) stream.start += bytes(raw) + 1;
  }
  const over = stream.lines.length - limit;
  if (over > 0) {
    for (const line of stream.lines.splice(limit, over)) stream.end -= line.bytes;
    stream.rest = '';
    stream.next = stream.end;
    stream.complete = false;
  }
  note(stream, reply);
  return older.length;
}

/** The service writes the log sizes of a run at its end only: while it runs, the reads know them. */
export function sized(run, journal) {
  if (!journal) return run;
  const size = (name) => Math.max(run.log?.[`${name}_bytes`] ?? 0, journal.streams[name].size);
  return { ...run, log: { ...run.log, stdout_bytes: size('stdout'), stderr_bytes: size('stderr') } };
}

/** The lines to show, the unfinished one last; its `id` is `'rest'`. */
export function shown(stream) {
  const text = stream.rest ? clean(stream.rest) : '';
  return text ? [...stream.lines, { id: 'rest', text }] : stream.lines;
}

/**
 * The journal of one run. `refresh()` reads what is new while following; `older(name)` reads one chunk
 * back and stops following; `resume()` returns to the end. One call at a time.
 */
export function createJournal({ rpc, project, run_id, onChange = () => {} }) {
  const streams = { stdout: createStream(), stderr: createStream() };
  let follow = true;
  let busy = false;
  let reads = 0;
  let failed = false;

  // Room for the unfinished lines is left in the total.
  const limit = (name) =>
    name === 'stderr' ? MAX_ERR_LINES - 1 : MAX_LINES - 2 - streams.stderr.lines.length;

  async function ask(name, args) {
    const frame = await rpc('logs', { project, run_id, stream: name, ...args }).catch(() => null);
    failed = !frame?.ok;
    return frame?.ok ? frame.result : null;
  }

  async function read(name) {
    const stream = streams[name];
    if (stream.complete) return false;
    const fresh = !stream.loaded || stream.behind;
    const reply = await ask(name, fresh ? { tail_bytes: TAIL_BYTES } : { offset: stream.next, max_bytes: NEXT_BYTES });
    // The owner may have scrolled away while the answer was on its way.
    if (!reply || !follow) return false;
    const before = `${stream.newest} ${stream.rest.length} ${stream.complete}`;
    (fresh ? tail : append)(stream, reply, limit(name));
    return fresh || before !== `${stream.newest} ${stream.rest.length} ${stream.complete}`;
  }

  async function once(job) {
    if (busy) return;
    busy = true;
    try {
      if (await job()) onChange();
    } finally {
      busy = false;
    }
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
    older(name) {
      follow = false;
      onChange();
      return once(async () => {
        const args = backRequest(streams[name]);
        if (!args) return false;
        const reply = await ask(name, args);
        return reply ? prepend(streams[name], reply, limit(name)) > 0 : true;
      });
    },
  };
}
