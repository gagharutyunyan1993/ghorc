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
/**
 * The bytes `text` took in the file, as near as the text tells. The service decodes the log lossily: a
 * byte that is not UTF-8 (cp866, cp1251) comes as one U+FFFD, so it counts as one byte. Never more than the
 * truth; the real positions come from `offset` and `next_offset` of the replies (`append`, `prepend`).
 */
export function bytes(text) {
  return encoder.encode(text).length - 2 * bad(text);
}

const bad = (text) => text.match(/\ufffd/g)?.length ?? 0;

/**
 * The sizes of `texts`, each `bytes(text) + extra[i]`, made to add up to `total`, the bytes the service
 * read for them. Bytes the text does not tell were lost at its U+FFFD, so they go there, in proportion.
 */
function fit(texts, extra, total) {
  const sizes = texts.map((text, i) => bytes(text) + extra[i]);
  const lost = total - sizes.reduce((sum, n) => sum + n, 0);
  if (lost <= 0 || !sizes.length) return sizes;
  const weights = texts.map(bad);
  const all = weights.reduce((sum, n) => sum + n, 0);
  if (!all) {
    sizes[sizes.length - 1] += lost;
    return sizes;
  }
  let share = 0;
  let given = 0;
  for (let i = 0; i < sizes.length; i++) {
    share += (lost * weights[i]) / all;
    const n = Math.round(share) - given;
    sizes[i] += n;
    given += n;
  }
  return sizes;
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
 * One stream: `lines` are whole lines starting at byte `start` and ending at `end`; `rest` is the line
 * not ended yet. The `id` of a line grows downwards and never repeats.
 */
export function createStream() {
  return { lines: [], rest: '', restBytes: 0, start: 0, end: 0, next: 0, size: 0, loaded: false, behind: false, truncated: false, complete: false, newest: 0, oldest: 0 };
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

/** `sizes`: the bytes of each line in the file, its end of line included. */
function push(stream, raws, sizes, limit) {
  // Lines that would be dropped at once are only counted.
  const skip = Math.max(0, raws.length - limit);
  if (skip) {
    for (const line of stream.lines) stream.start += line.bytes;
    stream.lines = [];
    for (let i = 0; i < skip; i++) {
      const n = sizes[i];
      stream.start += n;
      stream.end += n;
    }
  }
  for (let i = skip; i < raws.length; i++) {
    const n = sizes[i];
    stream.lines.push({ id: ++stream.newest, text: clean(raws[i]), bytes: n });
    stream.end += n;
  }
  trim(stream, limit);
}

/** The whole chunk `data` of bytes `from..to`, less the line it begins in the middle of. */
function whole(data, from, to) {
  const cut = from > 0 ? data.indexOf('\n') : -1;
  // A line longer than the chunk is shown from where the chunk starts.
  if (cut < 0 || cut === data.length - 1) return { data, start: from };
  const parts = [data.slice(0, cut + 1), data.slice(cut + 1)];
  return { data: parts[1], start: from + fit(parts, [0, 0], to - from)[0] };
}

/** A reply to `tail_bytes`: the stream starts over. */
export function tail(stream, reply, limit = MAX_LINES) {
  const { data, start } = whole(reply.data, reply.offset, reply.next_offset);
  stream.lines = [];
  stream.rest = '';
  stream.restBytes = 0;
  stream.start = start;
  stream.end = start;
  stream.loaded = true;
  append(stream, { ...reply, offset: start, data }, limit);
}

/** A reply to a read at `next`. */
export function append(stream, reply, limit = MAX_LINES) {
  const old = stream.rest;
  const parts = (old + reply.data).split('\n');
  stream.rest = parts.pop();
  const read = reply.next_offset - reply.offset;
  if (!parts.length) stream.restBytes += read;
  else {
    // The bytes of the chunk are known exactly; the part of the first line read before is known already.
    const texts = [parts[0].slice(old.length), ...parts.slice(1), stream.rest];
    const sizes = fit(texts, texts.map((_, i) => (i < parts.length ? 1 : 0)), read);
    sizes[0] += stream.restBytes;
    stream.restBytes = sizes.pop();
    push(stream, parts, sizes, limit);
  }
  // A line that never ends (a progress bar of CRs) must not grow without bound.
  if (stream.rest.length > 4 * LINE_MAX) {
    const written = lastWritten(stream.rest);
    if (written.length > 4 * LINE_MAX) {
      push(stream, [stream.rest], [stream.restBytes], limit);
      stream.rest = '';
      stream.restBytes = 0;
    } else {
      const kept = Math.min(bytes(written), stream.restBytes);
      stream.end += stream.restBytes - kept;
      stream.rest = written;
      stream.restBytes = kept;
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
  const { data, start } = whole(reply.data, reply.offset, reply.next_offset);
  const parts = data.split('\n');
  if (parts.at(-1) === '') parts.pop();
  const sizes = fit(parts, parts.map(() => 1), reply.next_offset - start);
  const keep = Math.min(limit, parts.length);
  const from = parts.length - keep;
  const lines = parts.slice(from).map((raw, i) => ({ id: stream.oldest - keep + i, text: clean(raw), bytes: sizes[from + i] }));
  stream.oldest -= keep;
  stream.lines.unshift(...lines);
  // Counted back from the end of the reply, which is where the first line shown began.
  stream.start = reply.next_offset - lines.reduce((sum, line) => sum + line.bytes, 0);
  const over = stream.lines.length - limit;
  if (over > 0) {
    for (const line of stream.lines.splice(limit, over)) stream.end -= line.bytes;
    stream.rest = '';
    stream.restBytes = 0;
    stream.next = stream.end;
    stream.complete = false;
  }
  note(stream, reply);
  return keep;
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
  let running = null;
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
        const args = backRequest(streams[name]);
        if (!args) return false;
        const reply = await ask(name, args);
        return reply ? prepend(streams[name], reply, limit(name)) > 0 : true;
      });
    },
  };
}
