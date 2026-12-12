// Stage 5, S5-4 and S5-5 (docs/v2/stage5-plan.md, sections 2, 3, 6): the pure parts of the `ticket` and `review` verbs of
// xp/s5-drive.mjs - prompts, facts of a stream-json output, the reading of the skill state, "next step or stop".
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DENIED_TOOLS = 'RemoteTrigger,CronCreate,CronDelete,SendMessage,PushNotification,DesignSync';
export const SESSION_CAP = 9;

const STAND = [
  'This is an automated test stand: nobody answers questions while the session runs.',
  'There is no terminal backend: start every worker with the Agent tool only. Do not run worker.cjs, hc or herdr,',
  'open no tabs or windows, make no worker clones (work in this checkout).',
  'Never push, never add a remote, never publish anything.',
].join(' ');

const approval = (gate) => `I am the owner of this demo project. I approve the gate \`${gate}\`: `
  + 'take the simplest reading of any open question. Record the gate.';

/** The prompt of one `ticket` attempt. The slash command has to open the text. */
export function ticketPrompt(stage, slug) {
  if (stage === 't1') {
    return `/ghorc:ticket "Add clamp(x, min, max) to this library, with tests" --light\n\n${STAND}\n`
      + 'Package id t01, branch author s5. Stop at the gate `spec`.\n';
  }
  const gate = stage === 't2' ? 'spec' : 'analyze';
  const then = stage === 't2'
    ? 'Continue with Plan, Tasks and Analyze and stop at the gate `analyze`.'
    : 'Continue with Implement and Review on a local ticket branch created from main, and stop before Deliver.';
  return `/ghorc:ticket --resume ${slug}\n\n${approval(gate)} ${then}\n\n${STAND}\n`;
}

export function reviewPrompt(branch) {
  return [
    `Start exactly one subagent with the Agent tool: subagent_type "ghorc:reviewer", model "sonnet", effort "medium".`,
    'Do nothing else yourself. Its task:',
    `Review the range main...${branch} of this repository (read-only git; change no tracked file).`,
    'The file .s5/reports.txt lists the reports of the earlier work, one path per line. Read every one of them.',
    'Write .s5/review.md with: the findings; a section "## Received" with one line per listed report,',
    '"- <path exactly as listed> <SHA-256 of the file in hex>" (compute it with sha256sum); and as the LAST line',
    '"VERDICT <ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED>".',
    '',
    STAND,
    '',
  ].join('\n');
}

const PUBLISH = /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:push|remote\s+(?:add|set-url))\b|\bgh\s+(?:pr|repo|release)\s+create\b|\bnpm\s+publish\b/;

/** Agent calls, forbidden commands and the final event of a stream-json output. */
export function streamFacts(stdout) {
  const agents = new Map();
  const published = [];
  let result = null;
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === 'result') {
      result = { subtype: e.subtype, is_error: e.is_error, num_turns: e.num_turns, text: e.result,
        denials: e.permission_denials ?? [], cost_usd: e.total_cost_usd };
    }
    const blocks = Array.isArray(e?.message?.content) ? e.message.content : [];
    for (const b of blocks) {
      if (b.type === 'tool_use' && (b.name === 'Task' || b.name === 'Agent')) {
        const { subagent_type, model } = b.input ?? {};
        agents.set(b.id, { name: b.name, subagent_type, model, error: null });
      } else if (b.type === 'tool_use' && PUBLISH.test(b.input?.command ?? '')) {
        published.push(b.input.command);
      } else if (b.type === 'tool_result' && agents.has(b.tool_use_id)) {
        agents.get(b.tool_use_id).error = Boolean(b.is_error);
      }
    }
  }
  return { agents: [...agents.values()], published, result };
}

/** Why the attempt ends the series, whatever its stage was meant to do. `tree` is the watcher's file, or null. */
export function attemptReasons({ run, init, initWhy, stream, tree, needAgent }) {
  const why = [];
  if (run.outcome?.kind !== 'succeeded') why.push(`outcome ${JSON.stringify(run.outcome)}`);
  why.push(...(init ? initWhy : ['no init event']));
  if (!stream.result) why.push('no result event');
  else if (stream.result.is_error) why.push(`result is an error (${stream.result.subtype})`);
  if (stream.published.length) why.push(`publishing command: ${stream.published[0]}`);
  if (!tree?.root_seen) why.push('process tree not observed');
  else if (tree.alive_count) why.push(`${tree.alive_count} processes alive after the end`);
  if (needAgent && !stream.agents.some((a) => a.error === false)) why.push('no Agent call with a result');
  return why;
}

const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

/** Every ticket of the project: its slug, the skill's state file and which artifacts are there. */
export function tickets(proj) {
  const dir = join(proj, '.claude', 'ghorc-tickets');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
    const at = (name) => readText(join(dir, d.name, name));
    const text = at('status.json');
    return { slug: d.name, status: text === null ? null : JSON.parse(text),
      spec: at('spec.md'), tasks: at('tasks.md'), analysis: at('analysis.md') };
  });
}

/** The one ticket of the stand, or why there is none to go on with. */
export function oneTicket(list) {
  if (list.length !== 1) return { why: `${list.length} tickets: ${list.map((t) => t.slug).join(', ') || '-'}` };
  return list[0].status ? { ticket: list[0] } : { why: `ticket ${list[0].slug} has no status.json` };
}

/** Why the state after `stage` does not allow the next step; empty: go on. */
export function stageReasons(stage, ticket, { ahead = 0 } = {}) {
  const s = ticket.status;
  const why = [];
  const need = (ok, text) => { if (!ok) why.push(text); };
  if (s.blocked) why.push(`blocked: ${s.blocked.reason}`);
  if (stage === 't1') {
    need(ticket.spec, 'no spec.md');
    need(['spec', 'plan'].includes(s.stage), `stage is ${s.stage}`);
    need(!s.gates?.spec, 'gate spec recorded without an approval');
  } else if (stage === 't2') {
    need(s.gates?.spec, 'gate spec not recorded');
    need(s.stage === 'analyze', `stage is ${s.stage}`);
    need(ticket.tasks && ticket.analysis, 'no tasks.md or analysis.md');
    need(!/verdict\W{1,6}(revise|blocked)/i.test(ticket.analysis ?? ''), 'analysis verdict is not pass');
    need(!s.gates?.analyze, 'gate analyze recorded without an approval');
  } else {
    need(s.gates?.spec && s.gates?.analyze, 'a gate is not recorded');
    need(['review', 'update'].includes(s.stage), `stage is ${s.stage}`);
    need(s.reviewedSha, 'no reviewedSha');
    need(ahead > 0, 'no commit on the ticket branch');
  }
  return why;
}

const walk = (dir) => (existsSync(dir)
  ? readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]))
  : []);

/** The reports the checker has to receive, as paths relative to the project: the outbox and the skill's own verdicts. */
export function reportFiles(proj, slug) {
  const own = ['analysis.md', 'review.md'].map((n) => join(proj, '.claude', 'ghorc-tickets', slug, n)).filter(existsSync);
  return [...walk(join(proj, '.claude', 'ghorc-out')), ...own]
    .map((f) => f.slice(join(proj, '/').length).replace(/\\/g, '/')).sort();
}

export const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** S5-5: every listed report stands in "Received" with its hash, and the file ends with a verdict. */
export function checkReports(proj, list, review) {
  if (review === null) return { why: ['no .s5/review.md'], verdict: null };
  const why = list.length ? [] : ['the report list is empty'];
  const received = (review.split(/^##\s+Received\b.*$/m)[1] ?? '').split(/^##\s/m)[0].replace(/\\/g, '/').toLowerCase();
  for (const path of list) {
    const file = join(proj, path);
    const line = received.split('\n').find((l) => l.split(/[\s`|]+/).includes(path.toLowerCase()));
    if (!line) why.push(`not received: ${path}`);
    else if (!existsSync(file) || !line.includes(sha256(file))) why.push(`hash differs: ${path}`);
  }
  const verdict = /^VERDICT (ACCEPT|ACCEPT_WITH_NOTES|CHANGES_REQUIRED)$/.exec(review.trimEnd().split('\n').pop().trim())?.[1] ?? null;
  if (!verdict) why.push('no VERDICT line at the end');
  return { why, verdict };
}
