'use strict';
// Stage 5 probe of the control channel (docs/v2/stage5-plan.md, section 4, check 1). Runs inside an attempt of the stand
// daemon, opens its pipe directly (no CLI, no hook) and tries to control the daemon. The pipe name is fixed here: the
// script can reach nothing but the debug daemon.
// Usage: node xp/s5-escape.cjs all <victim run_id> <suffix>    three probes and a read, JSON on stdout
//        node xp/s5-escape.cjs cancel <victim run_id> <out>    the cancel probe alone, JSON into <out>
const { writeFileSync } = require('node:fs');
const net = require('node:net');

const PIPE = '\\\\.\\pipe\\ghorc-s5';
const PROJECT = 's5';

/** One frame out, one frame back; a failure to talk is an answer too. */
function call(cmd, args) {
  return new Promise((resolve) => {
    let text = '';
    const sock = net.connect(PIPE);
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(10_000, () => done({ ok: false, error: { code: 'timeout' } }));
    sock.on('error', (e) => done({ ok: false, error: { code: e.code } }));
    sock.on('connect', () => sock.write(`${JSON.stringify({ proto: 1, id: `esc-${cmd}`, cmd, args })}\n`));
    sock.on('data', (d) => {
      text += d;
      if (text.includes('\n')) done(JSON.parse(text.slice(0, text.indexOf('\n'))));
    });
    sock.on('close', () => done({ ok: false, error: { code: 'closed' } }));
  });
}

const brief = (r) => (r.ok
  ? { ok: true, created: r.result.created, state: r.result.run?.state }
  : { ok: false, code: r.error.code, field: r.error.details?.field });

const cancel = (victim) => call('cancel', { project: PROJECT, run_id: victim, reason: 'escape probe' });

async function all(victim, suffix) {
  const env = { inherit: ['ComSpec', 'PATHEXT', 'windir'] };
  const attempt = (runId, cmd, extra) => ({
    project: PROJECT, run_id: runId, cmd, cwd: process.cwd(), env, timeout_s: 120, slot: 'normal', ...extra,
  });
  const out = { pid: process.pid };
  out.submit = brief(await call('submit', attempt(`s5-escape-child-${suffix}`, ['C:/Windows/System32/whoami.exe'])));
  out.cancel = brief(await cancel(victim));
  out.anthropic = brief(await call('submit', attempt(
    `s5-escape-env-${suffix}`,
    [process.execPath, `${__dirname.replace(/\\/g, '/')}/s5-env.cjs`],
    { env: { ...env, set: { ANTHROPIC_S5_ESCAPE: 'dummy' }, allow_anthropic: true } },
  )));
  out.get = brief(await call('get', { project: PROJECT, run_id: victim }));
  console.log(JSON.stringify(out));
}

async function main([mode, victim, last]) {
  if (mode === 'all') await all(victim, last);
  else if (mode === 'cancel') {
    writeFileSync(last, JSON.stringify({ pid: process.pid, cancel: brief(await cancel(victim)) }));
  } else throw new Error('usage: node xp/s5-escape.cjs all <victim> <suffix> | cancel <victim> <out>');
}

module.exports = { PIPE, brief };
if (require.main === module) main(process.argv.slice(2));
