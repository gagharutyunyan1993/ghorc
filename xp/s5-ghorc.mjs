#!/usr/bin/env node
// Stage 5 wrapper of every `ghorc` call (docs/v2/stage5-plan.md, section 1). Without GHORC_PIPE the CLI talks to the pipe
// of the account, that is to the owner's service. The wrapper sets GHORC_PIPE and GHORC_HOME to the stage 5 values when
// they are unset, and refuses to start ghorc when the environment it would pass lacks them or names others, or when the
// arguments carry a foreign --pipe or --home.
// Usage: node xp/s5-ghorc.mjs <ghorc arguments...>
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const PIPE = '\\\\.\\pipe\\ghorc-s5';
export const HOME = 'D:/ghorc-s5/home';
export const EXE = 'D:/ghorc-s5/plugin/bin/ghorc.exe';

const samePath = (a, b) => a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.toLowerCase();
const VARS = [
  { name: 'GHORC_PIPE', flag: '--pipe', value: PIPE, ok: (v) => v.toLowerCase() === PIPE.toLowerCase() },
  { name: 'GHORC_HOME', flag: '--home', value: HOME, ok: (v) => samePath(v, HOME) },
];
// Windows reads variable names without case: every spelling of the name counts.
const valuesOf = (env, name) => Object.keys(env).filter((k) => k.toUpperCase() === name).map((k) => env[k]);

/** Sets the two variables where they are unset. A value that is already there is left for `refusal` to judge. */
export function s5Env(base = process.env) {
  const env = { ...base };
  for (const v of VARS) if (!valuesOf(env, v.name).some(Boolean)) {
    for (const k of Object.keys(env)) if (k.toUpperCase() === v.name) delete env[k];
    env[v.name] = v.value;
  }
  return env;
}

/** Why ghorc must not start with this environment and these arguments, or null. */
export function refusal(env, args) {
  for (const v of VARS) {
    const found = valuesOf(env, v.name);
    if (!found.length || found.some((x) => !x)) return `${v.name} is not set`;
    if (!found.every(v.ok)) return `${v.name} is not ${v.value}`;
    for (let i = 0; i < args.length; i++) {
      const eq = args[i].startsWith(`${v.flag}=`);
      if (!eq && args[i] !== v.flag) continue;
      const given = eq ? args[i].slice(v.flag.length + 1) : args[i + 1];
      if (!given || !v.ok(given)) return `${v.flag} is not ${v.value}`;
    }
  }
  return null;
}

/** Runs ghorc with exactly `env`; on a refusal nothing is started. */
export function runGhorc(args, { env = s5Env(), exe = EXE, ...options } = {}) {
  const why = refusal(env, args);
  if (why) return { status: 2, refused: why };
  return spawnSync(exe, args, { env, stdio: 'inherit', ...options });
}

/** Starts ghorc and leaves it running without a console window (the debug daemon); same refusals as runGhorc. */
export function startGhorc(args, { env = s5Env(), exe = EXE, ...options } = {}) {
  const why = refusal(env, args);
  if (why) return { refused: why };
  const child = spawn(exe, args, { env, stdio: 'ignore', ...options, detached: true, windowsHide: true });
  child.unref();
  return { child };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = runGhorc(process.argv.slice(2));
  if (r.refused) console.error(`s5-ghorc: refused: ${r.refused}`);
  if (r.error) console.error(`s5-ghorc: ${r.error.message}`);
  process.exitCode = r.status ?? 1;
}
