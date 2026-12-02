'use strict';
// The text of a comment on its way to a merge request, pull request or issue, taken out of a shell command.
//
// recognises(command, powershell) -> boolean: only the recognition (cheap, reads no file), for a caller that decides before reading.
// extract(command, { powershell, cwd, root }) -> { recognised, opaque, texts, standIns }
//   recognised  a command segment truly starts one of the eight comment forms: gh pr|issue comment|review and
//               glab mr|issue note|comment. cmd.cjs segments() finds the command position, so a verb that only appears inside
//               other text (echo, a quoted string, a commit message, the heredoc of another command) is not recognised.
//   texts       the body strings found: --body / -b / --message / -m (also --flag=value and an attached short value), the
//               content of --body-file / -F, a heredoc or here-string given as `--body-file -`, a `$(cat <<'EOF' ...)` value.
//   opaque      the body is not readable here: stdin from a pipe, a variable, any other substitution, a file that is missing,
//               outside cwd, root and the temp directory, or over 64 KB. Then texts also holds the text of the unit that
//               carries the comment command (its pipeline, the heredocs it opens, the statements that assign the variables it
//               uses, the statements that write a body file that is missing or rewritten earlier in the same command); when the command cannot be read at all, the whole command.
//   standIns    the texts that are NOT the body but stand in for it (the opaque cases above); a subset of texts. A caller judges a
//               stand-in by its phrases only: its length and hedging say nothing about the comment.
// Bash quoting by default, PowerShell quoting when opts.powershell is set. Nothing here throws; an unexpected failure on a
// recognised command comes back as opaque with the whole command as the text.
//
// Light on purpose: only fs and path at load time; cmd.cjs is required when a command mentions gh or glab.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_FILE = 64 * 1024;
const MENTION = /(?:^|[^\w-])(?:gh|glab)(?:\.exe)?(?![\w-])/i;
const READ_SUB = ['list', 'view', 'get', 'show']; // glab mr|issue note <read subcommand>: a read, not a post
const REPO = String.raw`(?:\s+(?:-R|--repo)(?:=|\s+)\S+)*`; // the repo flag may sit between the group and the verb
const VERB = new RegExp(
  String.raw`^(?:\S*[\\/])?(?:gh(?:\.exe)?\s+(?:pr|issue)${REPO}\s+(?:comment|review)|glab(?:\.exe)?\s+(?:mr|issue)${REPO}\s+(?:note|comment)(?!${REPO}\s+(?:${READ_SUB.join('|')})(?:\s|$)))(?=\s|$)`,
  'i',
);
const SKIP_WORDS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'call', 'builtin', '{', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'export', 'local']);

// ---- reading a body file ------------------------------------------------------------------------------------------------

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  }
};
const isFsRoot = (d) => path.parse(d).root === d;
const insideOf = (dir, file) => {
  const rel = path.relative(process.platform === 'win32' ? dir.toLowerCase() : dir, process.platform === 'win32' ? file.toLowerCase() : file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

// The content of a file that lies under root, cwd or the OS temp directory (links resolved), at most 64 KB; null for anything else.
// A filesystem root (/, a drive root) as root or cwd is not a place to read from. ps: the path is a PowerShell word, where /tmp is no
// Git Bash spelling of the temp directory.
function readInside(p, cwd, root, ps) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return null;
  let q = p;
  if (process.platform === 'win32') {
    // Git Bash spells the temp dir /tmp/x: that is the user temp dir here, not <drive>:\tmp
    const t = ps ? null : /^\/tmp(?:\/(.*))?$/.exec(q);
    if (t) q = path.join(os.tmpdir(), t[1] || '');
    else {
      const m = /^\/([A-Za-z])(\/.*)?$/.exec(q); // /c/work/x as Git Bash spells it
      if (m) q = `${m[1]}:${m[2] || '/'}`;
    }
  }
  const given = [root, cwd].filter((d) => typeof d === 'string' && d).map(real).filter((d) => d && !isFsRoot(d));
  const dirs = [...given];
  const tmp = real(os.tmpdir());
  if (tmp && !isFsRoot(tmp)) dirs.push(tmp);
  if (!dirs.length) return null;
  const file = real(path.resolve(typeof cwd === 'string' && cwd ? cwd : dirs[0], q));
  if (!file || !dirs.some((d) => insideOf(d, file))) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

// ---- reading the command ------------------------------------------------------------------------------------------------

// The here-documents of the command through the one reader of cmd.cjs: the command without their bodies, and the bodies in
// the order of their operators.
function splitDocs(text, readHeredocs) {
  const hd = readHeredocs(text);
  if (!hd.all.size) return { text, docs: [] };
  const lines = text.split('\n');
  const docs = hd.docs.map((d) => ({ body: lines.slice(d.from, d.to).join('\n'), tag: lines[d.to].replace(/\r$/, '').replace(/^\t+/, '') }));
  return { text: lines.filter((_l, i) => !hd.all.has(i)).join('\n'), docs };
}

const REDIR_BASH = /(\d*)(<<<|<<-?|<>|<&|>&|>>|>\||&>>|&>|<|>)/y;
const REDIR_PS = /(\d*)(>>|>&|>|\*>&?|<)/y;
const NAME = /^\$(?:[A-Za-z_]\w*|[0-9@*#?!$-])/;
const PS_NAME = /^\$(?:env:|global:|script:|local:)?[A-Za-z_?][\w]*/i;

// Bash or PowerShell text -> items: words { k: 'w', v, dyn, docs, s, e }, operators { k: 'op', v }, redirections
// { k: 'r', v, doc }. A word holds the value after quote removal; dyn is true when the value is not known here (a variable,
// a substitution, a backtick). unsure is set whenever the reading may be wrong (an unclosed quote, a heredoc that does not
// line up), and the caller then falls back to the whole command.
function scan(s, ps, hd) {
  const n = s.length;
  const items = [];
  const st = { unsure: false, doc: 0 };
  const redir = ps ? REDIR_PS : REDIR_BASH;

  const takeDoc = () => {
    const d = hd.docs[st.doc++];
    if (!d) st.unsure = true;
    return d || null;
  };
  // the end of the (...) that opens at s[i]: the index after its ), or -1
  const skipParen = (i) => {
    let depth = 0;
    for (let j = i; j < n; j++) {
      const c = s[j];
      if (c === "'") {
        j = s.indexOf("'", j + 1);
        if (j < 0) return -1;
      } else if (c === '"') {
        j = skipDq(j);
        if (j < 0) return -1;
      } else if (c === '\\' || (ps && c === '`')) j++;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return j + 1;
    }
    return -1;
  };
  // the index of the quote that closes the double-quoted text opening at s[i], or -1
  const skipDq = (i) => {
    for (let k = i + 1; k < n; ) {
      const c = s[k];
      if (c === '\\' || (ps && c === '`')) k += 2;
      else if (c === '"') return k;
      else if (c === '$' && s[k + 1] === '(') {
        const e = skipParen(k + 1);
        if (e < 0) return -1;
        k = e;
      } else k++;
    }
    return -1;
  };
  // $( ... ) at s[i] ($ at i): { v, dyn, docs, end }. `cat <<'TAG'` with a body is the body itself; anything else is dynamic.
  const subst = (i) => {
    const end = skipParen(i + 1);
    if (end < 0) {
      st.unsure = true;
      return { v: s.slice(i), dyn: true, docs: [], end: n };
    }
    const inner = s.slice(i + 2, end - 1);
    if (!ps) {
      const m = /^\s*cat\s+<<-?\s*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_]\w*))\s*$/.exec(inner);
      if (m) {
        const d = takeDoc();
        if (d && d.tag === (m[1] ?? m[2] ?? m[3])) return { v: d.body, dyn: false, docs: [d.body], end };
        st.unsure = true;
        return { v: s.slice(i, end), dyn: true, docs: d ? [d.body] : [], end };
      }
      const docs = [];
      for (let k = (inner.match(/<<(?!<)/g) || []).length; k > 0; k--) {
        const d = takeDoc();
        if (d) docs.push(d.body);
      }
      return { v: s.slice(i, end), dyn: true, docs, end };
    }
    return { v: s.slice(i, end), dyn: true, docs: [], end };
  };

  const readDqBash = (i, w) => {
    i++;
    for (;;) {
      if (i >= n) {
        st.unsure = true;
        return i;
      }
      const c = s[i];
      if (c === '"') return i + 1;
      if (c === '\\') {
        const d = s[i + 1];
        if (d === '\n') i += 2;
        else if (d !== undefined && '$`"\\'.includes(d)) {
          w.v += d;
          i += 2;
        } else {
          w.v += '\\';
          i++;
        }
      } else if (c === '$' && s[i + 1] === '(') {
        const r = subst(i);
        w.v += r.v;
        w.dyn = w.dyn || r.dyn;
        w.docs.push(...r.docs);
        i = r.end;
      } else if (c === '$' && s[i + 1] === '{') {
        const j = s.indexOf('}', i + 2);
        if (j < 0) {
          st.unsure = true;
          return n;
        }
        w.v += s.slice(i, j + 1);
        w.dyn = true;
        i = j + 1;
      } else if (c === '$' && NAME.test(s.slice(i, i + 80))) {
        const m = NAME.exec(s.slice(i, i + 80));
        w.v += m[0];
        w.dyn = true;
        i += m[0].length;
      } else if (c === '`') {
        const j = s.indexOf('`', i + 1);
        if (j < 0) {
          st.unsure = true;
          return n;
        }
        w.v += s.slice(i, j + 1);
        w.dyn = true;
        i = j + 1;
      } else {
        w.v += c;
        i++;
      }
    }
  };

  const ESC = { n: '\n', t: '\t', r: '\r', 0: '\0' };
  const readDqPs = (i, w) => {
    i++;
    for (;;) {
      if (i >= n) {
        st.unsure = true;
        return i;
      }
      const c = s[i];
      if (c === '`') {
        const d = s[i + 1];
        if (d === undefined) return n;
        w.v += ESC[d] ?? d;
        i += 2;
      } else if (c === '"') {
        if (s[i + 1] === '"') {
          w.v += '"';
          i += 2;
        } else return i + 1;
      } else if (c === '$' && s[i + 1] === '(') {
        const r = subst(i);
        w.v += r.v;
        w.dyn = true;
        i = r.end;
      } else if (c === '$' && s[i + 1] === '{') {
        const j = s.indexOf('}', i + 2);
        if (j < 0) {
          st.unsure = true;
          return n;
        }
        w.v += s.slice(i, j + 1);
        w.dyn = true;
        i = j + 1;
      } else if (c === '$' && PS_NAME.test(s.slice(i, i + 80))) {
        const m = PS_NAME.exec(s.slice(i, i + 80));
        w.v += m[0];
        w.dyn = true;
        i += m[0].length;
      } else {
        w.v += c;
        i++;
      }
    }
  };

  const word = (i) => {
    const w = { k: 'w', v: '', dyn: false, q: false, docs: [], s: i, e: i };
    while (i < n) {
      const c = s[i];
      if (c === "'" || c === '"' || c === '\\' || (c === '$' && (s[i + 1] === "'" || s[i + 1] === '"'))) w.q = true;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '|' || c === ';' || c === '(' || c === ')' || c === '<' || c === '>') break;
      if (!ps && c === '&') break;
      if (c === "'") {
        if (ps) {
          i++;
          for (;;) {
            if (i >= n) {
              st.unsure = true;
              break;
            }
            if (s[i] === "'") {
              if (s[i + 1] === "'") {
                w.v += "'";
                i += 2;
                continue;
              }
              i++;
              break;
            }
            w.v += s[i++];
          }
        } else {
          const j = s.indexOf("'", i + 1);
          if (j < 0) {
            st.unsure = true;
            w.v += s.slice(i + 1);
            i = n;
          } else {
            w.v += s.slice(i + 1, j);
            i = j + 1;
          }
        }
      } else if (c === '"') i = ps ? readDqPs(i, w) : readDqBash(i, w);
      else if (!ps && c === '$' && (s[i + 1] === '"' || s[i + 1] === "'")) {
        if (s[i + 1] === '"') i = readDqBash(i + 1, w);
        else {
          let j = i + 2;
          let t = '';
          for (; j < n && s[j] !== "'"; j++) {
            if (s[j] === '\\') {
              const d = s[++j];
              t += d === 'n' ? '\n' : d === 't' ? '\t' : d === 'r' ? '\r' : d ?? '';
            } else t += s[j];
          }
          if (j >= n) st.unsure = true;
          w.v += t;
          i = j + 1;
        }
      } else if (ps && c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^[ \t]*\n/.test(s.slice(i + 2, i + 40))) {
        const q = s[i + 1];
        const from = s.indexOf('\n', i + 2) + 1;
        const j = s.indexOf(`\n${q}@`, from - 1);
        if (j < 0) {
          st.unsure = true;
          w.v += s.slice(from);
          i = n;
        } else {
          const body = s.slice(from, Math.max(from, j));
          w.v += body;
          w.here = true;
          if (q === '"' && /\$[A-Za-z_{(]/.test(body)) w.dyn = true;
          i = j + 3;
        }
      } else if (c === '\\' && !ps) {
        if (s[i + 1] === '\n') i += 2;
        else {
          w.v += s[i + 1] ?? '';
          i += 2;
        }
      } else if (c === '`' && ps) {
        if (s[i + 1] === '\n') i += 2;
        else {
          w.v += s[i + 1] ?? '';
          i += 2;
        }
      } else if (c === '$' && s[i + 1] === '(') {
        const r = subst(i);
        w.v += r.v;
        w.dyn = w.dyn || r.dyn;
        w.docs.push(...r.docs);
        i = r.end;
      } else if (c === '$' && s[i + 1] === '{') {
        const j = s.indexOf('}', i + 2);
        if (j < 0) {
          st.unsure = true;
          w.v += s.slice(i);
          i = n;
        } else {
          w.v += s.slice(i, j + 1);
          w.dyn = true;
          i = j + 1;
        }
      } else if (c === '$' && (ps ? PS_NAME : NAME).test(s.slice(i, i + 80))) {
        const m = (ps ? PS_NAME : NAME).exec(s.slice(i, i + 80));
        w.v += m[0];
        w.dyn = true;
        i += m[0].length;
      } else if (c === '`' && !ps) {
        const j = s.indexOf('`', i + 1);
        if (j < 0) {
          st.unsure = true;
          w.v += s.slice(i);
          i = n;
        } else {
          w.v += s.slice(i, j + 1);
          w.dyn = true;
          i = j + 1;
        }
      } else {
        w.v += c;
        i++;
      }
    }
    w.e = i;
    return w;
  };

  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '\n') {
      items.push({ k: 'op', v: '\n', s: i, e: i + 1 });
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r') i++;
    else if (c === '#') {
      while (i < n && s[i] !== '\n') i++;
    } else if (c === '\\' && !ps && s[i + 1] === '\n') i += 2;
    else if (c === '`' && ps && s[i + 1] === '\n') i += 2;
    else if ((c === '&' && s[i + 1] === '&') || (c === '|' && s[i + 1] === '|')) {
      items.push({ k: 'op', v: c + c, s: i, e: i + 2 });
      i += 2;
    } else if (c === '|') {
      const len = s[i + 1] === '&' ? 2 : 1;
      items.push({ k: 'op', v: '|', s: i, e: i + len });
      i += len;
    } else {
      redir.lastIndex = i;
      const m = redir.exec(s);
      if (m) {
        const op = m[2];
        const it = { k: 'r', v: op, fd: m[1], doc: null, s: i, e: i + m[0].length };
        if (op === '<<' || op === '<<-') it.doc = takeDoc();
        items.push(it);
        i += m[0].length;
      } else if (c === ';' || c === '&' || c === '(' || c === ')') {
        items.push({ k: 'op', v: c, s: i, e: i + 1 });
        i++;
      } else {
        const w = word(i);
        if (w.e === i) i++;
        else {
          items.push(w);
          i = w.e;
        }
      }
    }
  }
  return { items, unsure: st.unsure, left: hd.docs.length - st.doc };
}

// items -> units: [{ s, e, stages: [{ words, stdin }] }]. A pipe starts a stage; every other operator starts a unit.
function group(items, st) {
  const units = [];
  let unit = null;
  let stage = null;
  const open = () => {
    unit = { s: Infinity, e: 0, stages: [] };
    units.push(unit);
    next();
  };
  const next = () => {
    stage = { words: [], stdin: null, writes: [], ops: [], redirs: [], dynWrite: false };
    unit.stages.push(stage);
  };
  const span = (it) => {
    unit.s = Math.min(unit.s, it.s);
    unit.e = Math.max(unit.e, it.e);
  };
  open();
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (it.k === 'op') {
      if (it.v === '|') next();
      else open();
    } else if (it.k === 'w') {
      span(it);
      stage.words.push(it);
    } else {
      span(it);
      const t = items[k + 1] && items[k + 1].k === 'w' ? items[++k] : null;
      if (!t) continue;
      span(t);
      if (it.v === '<<' || it.v === '<<-') {
        // dyn: the delimiter is not quoted and the text holds $ or a backtick, so the shell expands it: the text is not what is written
        if (it.doc && it.doc.tag === t.v) stage.stdin = { type: 'doc', text: it.doc.body, dyn: !t.q && /[$`]/.test(it.doc.body) };
        else st.unsure = true;
      } else if (it.v === '<<<') stage.stdin = { type: 'str', text: t.v, dyn: t.dyn };
      else if (it.v === '<') stage.stdin = { type: 'file', text: t.v, dyn: t.dyn };
      else if (WRITE_OPS.has(it.v)) {
        stage.redirs.push({ op: it.v, fd: it.fd, target: t.v, dyn: t.dyn });
        if (t.dyn) stage.dynWrite = true; // the file it writes is not known here
        else if (!(it.v === '>&' && /^(?:\d+|-)$/.test(t.v))) {
          stage.writes.push(t.v); // >&2 duplicates a descriptor: it names no file
          stage.ops.push(it.v);
        }
      }
    }
  }
  return units.filter((u) => u.stages.some((g) => g.words.length));
}

const WRITE_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '*>', '*>>', '>&']);
const progOf = (w) => w.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '').toLowerCase();

// The index of the program word of a stage (leading assignments, wrappers and shell keywords skipped), or -1.
function commandIndex(words) {
  for (let i = 0; i < words.length; i++) {
    const v = words[i].v;
    if (/^[A-Za-z_]\w*\+?=/.test(v) || SKIP_WORDS.has(v.toLowerCase())) continue;
    if (/^\$[\w:{}]+\+?=/.test(v)) continue;
    if (/^\$[\w:{}]+$/.test(v) && words[i + 1] && /^\+?=$/.test(words[i + 1].v)) {
      i++;
      continue;
    }
    if (i > 0 && v.startsWith('-')) continue;
    return i;
  }
  return -1;
}

// The comment command of a stage: { args } or null.
function commentCommand(words) {
  const i = commandIndex(words);
  if (i < 0 || !words[i + 2] || words[i].dyn) return null;
  const prog = progOf(words[i].v);
  const a = words[i + 1].v.toLowerCase();
  let j = i + 2;
  for (;;) {
    // the repo flag between the group and the verb: -R x, --repo x, --repo=x
    const v = words[j] ? words[j].v : '';
    if (v === '-R' || v === '--repo') j += 2;
    else if (/^(?:-R|--repo)=/.test(v)) j += 1;
    else break;
  }
  if (!words[j]) return null;
  const b = words[j].v.toLowerCase();
  const ok = (prog === 'gh' && (a === 'pr' || a === 'issue') && (b === 'comment' || b === 'review')) || (prog === 'glab' && (a === 'mr' || a === 'issue') && (b === 'note' || b === 'comment'));
  if (!ok) return null;
  let r = j + 1; // glab ... note [-R x] list: the read subcommand may follow the repo flag
  for (;;) {
    const v = words[r] ? words[r].v : '';
    if (v === '-R' || v === '--repo') r += 2;
    else if (/^(?:-R|--repo)=/.test(v)) r += 1;
    else break;
  }
  if (prog === 'glab' && words[r] && READ_SUB.includes(words[r].v.toLowerCase())) return null; // a read, not a post
  return { prog, args: words.slice(j + 1) };
}

// Where the body comes from: [{ kind: 'text' | 'file', word }] and, for a flag with no value, { missing: true }. Short flags are read the
// way the CLIs read them: -b x, -bx, -b=x, and a combined -rb x (the letters before a value flag are switches).
function bodySources(args) {
  const out = [];
  const KIND = { b: 'text', m: 'text', F: 'file' };
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.v === '--') break;
    let kind = null;
    let attached = null;
    const long = /^--(body|message|body-file)(?:=([\s\S]*))?$/.exec(a.v);
    if (long) {
      kind = long[1] === 'body-file' ? 'file' : 'text';
      attached = long[2];
    } else if (/^-[A-Za-z]/.test(a.v)) {
      for (let c = 1; c < a.v.length; c++) {
        const ch = a.v[c];
        if (KIND[ch]) {
          kind = KIND[ch];
          const rest = a.v.slice(c + 1);
          attached = rest === '' ? undefined : rest.startsWith('=') ? rest.slice(1) : rest;
          break;
        }
        if (ch === 'R') {
          if (c === a.v.length - 1) k++; // the repo value is the next word
          break;
        }
      }
    }
    if (!kind) continue;
    if (attached !== undefined && attached !== null) out.push({ kind, word: { v: attached, dyn: a.dyn } });
    else if (args[k + 1]) out.push({ kind, word: args[++k] });
    else out.push({ missing: true });
  }
  return out;
}

// The statements of the command that write the file a word names, as units: the body that a call posts from a file it makes in
// the same command. A statement counts when it redirects into the file (> and >>), or when its words name the path and its program
// is not a plain reader (tee, Set-Content, Out-File, Add-Content, cp, mv, [IO.File]::WriteAllText, sed -i, ...): which way it
// changes the file is not known, so it stands in. Another comment command naming the file is no writer.
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'ls', 'stat', 'test', '[', '[[', 'file', 'type', 'get-content', 'gc', 'select-string', 'sls', 'diff', 'cmp', 'readlink', 'realpath', 'echo', 'printf', 'write-output', 'write-host', 'test-path', 'get-item', 'resolve-path', 'get-childitem', 'nl', 'bat', 'jq', 'chmod', 'sha1sum', 'sha256sum', 'md5sum']);
const CD_WORDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
function writers(word, units, cwd) {
  const key = (p) => {
    const q = path.resolve(typeof cwd === 'string' && cwd ? cwd : '.', p);
    return process.platform === 'win32' ? q.toLowerCase() : q;
  };
  if (word.dyn || typeof word.v !== 'string' || !word.v) return [];
  const want = key(word.v);
  return units.filter((u) =>
    u.stages.some((g) => {
      if (g.dynWrite || g.writes.some((p) => key(p) === want)) return true; // a redirect to a dynamic target may name the file
      const i = commandIndex(g.words);
      if (i < 0 || READERS.has(progOf(g.words[i].v)) || commentCommand(g.words)) return false;
      return g.words.slice(i).some((w) => !w.dyn && !w.v.startsWith('-') && [w.v, ...w.v.split(/[,;]/)].some((c) => c && key(c) === want));
    }),
  );
}

// True when an earlier statement changes the directory (cd, pushd, Set-Location, sl): a relative path then names a file that this
// reading cannot place.
function movedAway(units) {
  return units.some((u) =>
    u.stages.some((g) => {
      const i = commandIndex(g.words);
      return i >= 0 && CD_WORDS.has(progOf(g.words[i].v));
    }),
  );
}
const isRelative = (p) => !(path.isAbsolute(p) || /^[\/~]/.test(p) || /^[A-Za-z]:/.test(p));

// The text a here-document or here-string wrote into the file a word names, when every statement that writes it is of that kind: that
// text is the body, judged as one. A here-document counts when it is written by `cat > f` / `cat >> f` and its text is not expanded
// by the shell (a quoted delimiter, or no $ and no backtick in it). A here-string counts in two exact forms only: the sole word of a
// stage piped directly into Set-Content / Out-File / Add-Content (a pipeline of two stages), or the literal -Value argument of one of
// them with no other value-bearing word. Any other writer gives null: the statements stand in for the body.
const PS_WRITERS = new Set(['set-content', 'out-file', 'add-content']);
const PS_SWITCHES = new Set(['-append', '-force', '-nonewline', '-noclobber']);
const PS_VALUED = new Set(['-encoding', '-path', '-filepath', '-literalpath']);
function hereString(u, g, i) {
  const rest = g.words.slice(i + 1);
  let text = null;
  let target = null;
  let positional = 0;
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    const f = w.v.toLowerCase();
    if (w.dyn || w.here) return null;
    if (f.startsWith('-')) {
      if (PS_SWITCHES.has(f)) continue;
      if (PS_VALUED.has(f)) {
        if (!rest[k + 1] || rest[k + 1].dyn || rest[k + 1].here) return null;
        k++;
        if (f !== '-encoding') target = rest[k].v;
        continue;
      }
      if (f === '-value' && text === null && rest[k + 1] && rest[k + 1].here && !rest[k + 1].dyn) {
        text = rest[++k].v;
        continue;
      }
      return null;
    }
    if (++positional > 1 || target !== null) return null; // a positional word is the path, the second one a value
    target = w.v;
  }
  if (target === null) return null;
  const append = /^add-content$/.test(progOf(g.words[i].v)) || g.words.some((w) => /^-append$/i.test(w.v));
  if (text !== null) return u.stages.length === 1 ? { text, target, append } : null;
  const first = u.stages[0];
  const piped = u.stages.length === 2 && u.stages[1] === g && first.words.length === 1 && first.words[0].here && !first.words[0].dyn;
  return piped ? { text: first.words[0].v, target, append } : null;
}
function heredocBodies(units, word, cwd) {
  const key = (p) => {
    const q = path.resolve(typeof cwd === 'string' && cwd ? cwd : '.', p);
    return process.platform === 'win32' ? q.toLowerCase() : q;
  };
  const want = key(word.v);
  let text = '';
  for (const u of units) {
    if (u.stages.some((g) => g.dynWrite)) return null;
    let got = null;
    for (const g of u.stages) {
      const i = commandIndex(g.words);
      const prog = i >= 0 ? progOf(g.words[i].v) : '';
      const at = g.writes.findIndex((p) => key(p) === want);
      if (at >= 0) {
        const plain = prog === 'cat' && g.words.slice(i + 1).every((w) => w.v.startsWith('-'));
        if (!plain || !g.stdin || g.stdin.type !== 'doc' || g.stdin.dyn) return null;
        got = { text: g.stdin.text, append: g.ops[at] === '>>' || g.ops[at] === '&>>' };
      } else if (PS_WRITERS.has(prog) && g.words.slice(i + 1).some((w) => !w.dyn && key(w.v) === want)) {
        const hs = hereString(u, g, i);
        if (!hs || key(hs.target) !== want) return null;
        got = hs;
      }
    }
    if (!got) return null;
    text = got.append ? `${text}${text ? '\n' : ''}${got.text}` : got.text;
  }
  return text;
}

// The units that write through a descriptor an `exec N> file` of the given writers opened (a `>&N` redirect): they carry the text that
// reaches the file, so they stand in with the writers. exec with no number opens stdout: every unit then stands in.
function throughDescriptor(ws, units) {
  const fds = new Set();
  for (const u of ws) {
    for (const g of u.stages) {
      if (!g.words.some((w) => w.v === 'exec')) continue;
      for (const r of g.redirs) fds.add(/^\d+$/.test(r.fd) ? r.fd : r.fd === '' ? '1' : '*');
      if (g.words.some((w) => /^\{\w+\}$/.test(w.v))) fds.add('*');
    }
  }
  if (!fds.size) return [];
  if (fds.has('1')) return units;
  return units.filter((u) => u.stages.some((g) => g.redirs.some((r) => r.op === '>&' && (fds.has('*') || r.dyn || fds.has(r.target)))));
}

// The statements that assign the variables a word refers to (name=..., export name=..., $name = ...), as units.
function assigners(word, units) {
  const names = new Set();
  for (const m of word.v.matchAll(/\$\{?(?:env:)?([A-Za-z_]\w*)/gi)) names.add(m[1].toLowerCase());
  if (!names.size) return [];
  return units.filter((u) => {
    const w = u.stages[0].words;
    const i = w.findIndex((x) => !SKIP_WORDS.has(x.v.toLowerCase()));
    if (i < 0) return false;
    const m = /^\$?\{?(?:env:)?([A-Za-z_]\w*)\}?\+?=/i.exec(w[i].v) || (w[i + 1] && /^\+?=$/.test(w[i + 1].v) ? /^\$\{?(?:env:)?([A-Za-z_]\w*)\}?$/i.exec(w[i].v) : null);
    return !!m && names.has(m[1].toLowerCase());
  });
}

function unitText(unit, text) {
  const parts = [text.slice(unit.s, unit.e).trim()];
  for (const g of unit.stages) {
    for (const w of g.words) parts.push(...w.docs);
    if (g.stdin && g.stdin.type === 'doc') parts.push(g.stdin.text);
  }
  return parts.filter(Boolean).join('\n');
}

// A shell started with a script argument (bash -c "...", pwsh -Command "..."): { text, ps } or null.
function shellScript(words) {
  const i = commandIndex(words);
  if (i < 0 || words[i].dyn) return null;
  const prog = progOf(words[i].v);
  const isPs = prog === 'powershell' || prog === 'pwsh';
  if (!isPs && !['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(prog)) return null;
  for (let k = i + 1; k < words.length - 1; k++) {
    const f = words[k].v;
    if (isPs ? /^-(?:c|command)$/i.test(f) : /^-[A-Za-z]*c$/.test(f)) return words[k + 1].dyn ? null : { text: words[k + 1].v, ps: isPs };
  }
  return null;
}

// One command text read with one quoting. Adds to ctx: texts, found (comment commands seen), opaque (a body not readable).
function analyse(command, ps, depth, o, ctx) {
  const cmd = require('./cmd.cjs');
  const whole = command.replace(/\r\n/g, '\n');
  const hd = ps ? { text: whole, docs: [] } : splitDocs(whole, cmd.readHeredocs);
  const r = scan(hd.text, ps, hd);
  const units = group(r.items, r);
  if (r.unsure || r.left > 0) {
    // the reading may be wrong (an open quote, a heredoc that does not line up): the whole text is the safe answer
    ctx.opaque = true;
    ctx.stand(command);
  }
  for (const unit of units) {
    unit.stages.forEach((stage, si) => {
      const cc = commentCommand(stage.words);
      if (!cc) {
        const sh = depth < 2 ? shellScript(stage.words) : null;
        if (sh && MENTION.test(sh.text)) analyse(sh.text, sh.ps, depth + 1, o, ctx);
        return;
      }
      ctx.found++;
      let blind = false;
      const vars = [];
      const made = []; // body files that could not be read: the statements that write them stand in
      const fromFile = (p) => {
        // a file that an earlier statement of the same command writes is not read: what is on disk now is stale. When every such
        // statement is a here-document (cat > f) or here-string (Set-Content f), its text is the body. After an earlier cd a relative
        // path is not read either: gh posts the file of the new directory.
        const before = units.slice(0, units.indexOf(unit));
        if (isRelative(p) && movedAway(before)) {
          blind = true; // the cd rule comes first: nothing is resolved for a relative path, the statements stand in
          made.push({ v: p, dyn: false });
          return;
        }
        const wr = writers({ v: p, dyn: false }, before, o.cwd);
        const here = wr.length ? heredocBodies(wr, { v: p }, o.cwd) : null;
        if (here !== null) {
          if (here.trim()) ctx.body(here);
          return;
        }
        const t = wr.length ? null : readInside(p, o.cwd, o.root, ps);
        if (t === null) {
          blind = true;
          made.push({ v: p, dyn: false });
        } else if (t.trim()) ctx.body(t);
      };
      const fromStdin = () => {
        const sin = stage.stdin;
        if (sin && sin.type === 'doc' && sin.dyn) blind = true; // the shell expands the text: it is not what is posted
        else if (sin && sin.type === 'doc') ctx.body(sin.text);
        else if (sin && sin.type === 'str' && !sin.dyn) ctx.body(sin.text);
        else if (sin && sin.type === 'str') {
          blind = true;
          vars.push({ v: sin.text });
        } else if (sin && sin.type === 'file' && !sin.dyn) fromFile(sin.text);
        else blind = true; // a pipe, or nothing: stdin of the hook is not the body
      };
      const sources = bodySources(cc.args);
      for (const src of sources) {
        if (src.missing) blind = true;
        else if (src.word.dyn) {
          blind = true;
          vars.push(src.word);
        } else if (src.kind === 'text') {
          if (src.word.v.trim()) ctx.body(src.word.v);
        } else if (src.word.v === '-') fromStdin();
        else fromFile(src.word.v);
      }
      // glab mr|issue note with no body flag reads its message from stdin when there is one (nothing there: an editor, no body)
      if (cc.prog === 'glab' && !sources.length && (si > 0 || stage.stdin)) fromStdin();
      if (blind) {
        ctx.opaque = true;
        ctx.stand(unitText(unit, hd.text));
        for (const v of vars) for (const u of assigners(v, units)) if (u !== unit) ctx.stand(unitText(u, hd.text));
        for (const v of made) {
          const ws = writers(v, units, o.cwd);
          for (const u of [...ws, ...throughDescriptor(ws, units)]) if (u !== unit) ctx.stand(unitText(u, hd.text));
        }
      }
    });
  }
}

// True when a command segment truly starts a comment form (nothing is read from disk).
function recognises(command, powershell) {
  if (typeof command !== 'string' || !MENTION.test(command)) return false;
  try {
    return !!require('./cmd.cjs').matches(command, [VERB], { powershell: !!powershell });
  } catch {
    return false; // the command reader failed: nothing is recognised
  }
}

function extract(command, opts) {
  const res = { recognised: false, opaque: false, texts: [], standIns: [] };
  const o = opts && typeof opts === 'object' ? opts : {};
  const ps = !!o.powershell;
  if (!o.recognised && !recognises(command, ps)) return res; // o.recognised: the caller has just checked, the check is not paid twice
  res.recognised = true;
  const ctx = { texts: [], bodies: new Set(), standIns: [], found: 0, opaque: false };
  ctx.body = (t) => {
    ctx.texts.push(t);
    ctx.bodies.add(t);
  };
  ctx.stand = (t) => {
    ctx.texts.push(t);
    ctx.standIns.push(t);
  };
  try {
    analyse(command, ps, 0, o, ctx);
    // a recognised command the reading did not reach (inside a substitution, a wrapper it does not know): the whole command
    if (!ctx.found) {
      ctx.opaque = true;
      ctx.stand(command);
    }
  } catch {
    ctx.opaque = true;
    ctx.stand(command);
  }
  res.opaque = ctx.opaque;
  res.texts = [...new Set(ctx.texts)];
  res.standIns = [...new Set(ctx.standIns)].filter((t) => !ctx.bodies.has(t));
  return res;
}

module.exports = { extract, recognises };
