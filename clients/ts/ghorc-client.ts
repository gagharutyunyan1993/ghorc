// Client of the ghorc v2 protocol (docs/v2/protocol.md) for Node 24: runs the `ghorc` CLI with
// --json, parses the single response frame and sorts the outcome into three kinds. No
// dependencies, no build step: Node strips the types when it runs this file.

import { spawn } from "node:child_process";

export type Retry = "later" | "never";

export interface ErrorBody {
  code: string;
  message: string;
  retry: Retry;
  details?: Record<string, unknown>;
}

/**
 * `ok`: exit code 0. `later`: exit code 75, the same request may pass later (the daemon is
 * away, draining or of another version). `error`: exit code 1, repeating gives the same error.
 */
export type Reply<T = Record<string, any>> =
  | { kind: "ok"; result: T }
  | { kind: "later"; error: ErrorBody }
  | { kind: "error"; error: ErrorBody };

export type Run = Record<string, any> & { project: string; run_id: string; state: string };
export type GhorcEvent = Record<string, any> & { seq: number; kind: string };

/** The CLI refused the call (exit code 2) or printed something that is not a response frame. */
export class GhorcClientError extends Error {}

/** A reply that had to be `ok` was not. */
export class GhorcReplyError extends Error {
  reply: Reply<unknown>;
  constructor(what: string, reply: Reply<unknown>) {
    const e = reply.kind === "ok" ? undefined : reply.error;
    super(`${what}: ${e ? `${e.code}: ${e.message}` : "unexpected ok"}`);
    this.reply = reply;
  }
}

export interface ClientOptions {
  /** Path of the `ghorc` executable. Default: `GHORC_BIN`, else `ghorc` from PATH. */
  bin?: string;
  /** Pipe name for `GHORC_PIPE`. Default: whatever the environment says. */
  pipe?: string;
  /** Extra environment for the CLI process. */
  env?: Record<string, string>;
}

export interface RetryPolicy {
  /** Calls in total, the first one included. Default 5. */
  attempts?: number;
  /** Pause before attempt n+1 is `delayMs * n`. Default 100. */
  delayMs?: number;
}

export type SubmitReply = Reply<{ created: boolean; run: Run }> & { attempts: number };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GhorcClient {
  bin: string;
  pipe: string | undefined;
  env: Record<string, string>;

  constructor(options: ClientOptions = {}) {
    this.bin = options.bin ?? process.env.GHORC_BIN ?? "ghorc";
    this.pipe = options.pipe;
    this.env = options.env ?? {};
  }

  /** One CLI run with the arguments given as ready JSON text. */
  async callRaw<T = Record<string, any>>(cmd: string, argsJson: string): Promise<Reply<T>> {
    const env: Record<string, string | undefined> = { ...process.env, ...this.env };
    if (this.pipe !== undefined) env.GHORC_PIPE = this.pipe;
    const { code, stdout, stderr } = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(this.bin, [cmd, "--json", "--args", "-"], { env, windowsHide: true });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
        child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
        child.on("error", reject);
        child.on("close", (c) => resolve({ code: c ?? -1, stdout: out, stderr: err }));
        child.stdin.on("error", () => {}); // the CLI may exit before it reads everything
        child.stdin.end(argsJson);
      },
    );
    if (code === 2) throw new GhorcClientError(`ghorc refused the call: ${stderr.trim()}`);
    if (code !== 0 && code !== 1 && code !== 75) {
      throw new GhorcClientError(`ghorc exited with ${code}: ${stderr.trim()}`);
    }
    let frame: any;
    try {
      frame = JSON.parse(stdout);
    } catch {
      throw new GhorcClientError(`ghorc printed no response frame (exit ${code}): ${stdout.slice(0, 200)}`);
    }
    if (code === 0) {
      if (frame?.ok !== true) throw new GhorcClientError("exit code 0 without an ok frame");
      return { kind: "ok", result: frame.result as T };
    }
    const error = frame?.error as ErrorBody | undefined;
    if (frame?.ok !== false || !error) throw new GhorcClientError(`exit code ${code} without an error frame`);
    return { kind: code === 75 ? "later" : "error", error };
  }

  call<T = Record<string, any>>(cmd: string, args: object = {}): Promise<Reply<T>> {
    return this.callRaw<T>(cmd, JSON.stringify(args));
  }

  /** The result, or a thrown `GhorcReplyError` for anything but `ok`. */
  async expect<T = Record<string, any>>(cmd: string, args: object = {}): Promise<T> {
    const reply = await this.call<T>(cmd, args);
    if (reply.kind !== "ok") throw new GhorcReplyError(cmd, reply);
    return reply.result;
  }

  hello() {
    return this.expect("hello", { client: "ghorc-client.ts" });
  }
  status() {
    return this.expect("status");
  }
  get(project: string, runId: string) {
    return this.call<{ run: Run }>("get", { project, run_id: runId });
  }
  cancel(project: string, runId: string, reason?: string) {
    return this.call<{ run: Run }>("cancel", { project, run_id: runId, ...(reason ? { reason } : {}) });
  }
  list(args: { project?: string; states?: string[]; limit?: number } = {}) {
    return this.call<{ runs: Run[]; as_of_seq: number; truncated: boolean; epoch: string }>("list", args);
  }
  /** `epoch`: the database the cursor belongs to; another one is `cursor_expired`. */
  events(after: number, limit?: number, epoch?: string) {
    return this.call<{ events: GhorcEvent[]; oldest_seq: number; latest_seq: number; epoch: string }>(
      "events",
      { after, ...(limit ? { limit } : {}), ...(epoch ? { epoch } : {}) },
    );
  }

  /**
   * Submits a run. The request is turned into text once; every retry sends exactly those bytes,
   * so the daemon sees the same key and the same content (protocol, section 10). Any `later`
   * reply is retried: the answer may have been lost after the run was created, and
   * `version_mismatch` and `draining` executed nothing. `created: false` after a retry means the
   * first attempt had reached the daemon. After the last attempt the `later` reply is returned,
   * not thrown: the caller decides what waiting longer means.
   */
  async submit(request: object, policy: RetryPolicy = {}): Promise<SubmitReply> {
    const attempts = Math.max(1, policy.attempts ?? 5);
    const delayMs = policy.delayMs ?? 100;
    const body = JSON.stringify(request);
    let reply: Reply<{ created: boolean; run: Run }>;
    for (let n = 1; ; n++) {
      reply = await this.callRaw("submit", body);
      if (reply.kind !== "later" || n >= attempts) return { ...reply, attempts: n };
      await sleep(delayMs * n);
    }
  }
}

/**
 * Follows the events of a daemon. State is a map of runs and a cursor with its epoch. When the
 * daemon no longer stores events after the cursor, or its database is another one
 * (`cursor_expired`), the state is rebuilt from `list` and the cursor is set to its `as_of_seq`
 * (protocol, section 6). A `list` cut to the frame (`truncated`) cannot rebuild the state.
 */
export class RunTracker {
  client: GhorcClient;
  project: string | undefined;
  cursor: number | null = null;
  /** Database identity the cursor belongs to. */
  epoch: string | undefined;
  runs = new Map<string, Run>();
  /** How many times the state was rebuilt from `list`, the first build included. */
  rebuilds = 0;

  constructor(client: GhorcClient, project?: string) {
    this.client = client;
    this.project = project;
  }

  static key(project: string, runId: string): string {
    return `${project}/${runId}`;
  }

  /** Rebuilds the state from `list`. */
  async rebuild(): Promise<void> {
    const runs = new Map<string, Run>();
    const filter = this.project === undefined ? {} : { project: this.project };
    const r = await this.client.list({ ...filter, limit: 1000 });
    if (r.kind !== "ok") throw new GhorcReplyError("list", r);
    if (r.result.truncated) throw new GhorcClientError("more than 1000 runs: narrow the project");
    for (const run of r.result.runs) runs.set(RunTracker.key(run.project, run.run_id), run);
    this.runs = runs;
    this.cursor = r.result.as_of_seq;
    this.epoch = r.result.epoch;
    this.rebuilds++;
  }

  /**
   * One poll: new events, runs they touch refreshed with `get`. Returns the events and whether
   * the state had to be rebuilt (then the events are not returned: the state already has them).
   */
  async poll(limit?: number): Promise<{ events: GhorcEvent[]; rebuilt: boolean }> {
    if (this.cursor === null) {
      await this.rebuild();
      return { events: [], rebuilt: true };
    }
    const r = await this.client.events(this.cursor, limit, this.epoch);
    if (r.kind === "error" && r.error.code === "cursor_expired") {
      await this.rebuild();
      return { events: [], rebuilt: true };
    }
    if (r.kind !== "ok") throw new GhorcReplyError("events", r);
    const touched = new Map<string, [string, string]>();
    for (const e of r.result.events) {
      if (typeof e.project === "string" && typeof e.run_id === "string") {
        if (this.project === undefined || e.project === this.project) {
          touched.set(RunTracker.key(e.project, e.run_id), [e.project, e.run_id]);
        }
      }
      this.cursor = e.seq;
    }
    for (const [key, [project, runId]] of touched) {
      const g = await this.client.get(project, runId);
      if (g.kind !== "ok") throw new GhorcReplyError(`get ${key}`, g);
      this.runs.set(key, g.result.run);
    }
    return { events: r.result.events, rebuilt: false };
  }
}
