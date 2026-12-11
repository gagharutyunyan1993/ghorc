// A run lasts the seconds it asks for; CLI exit codes; the client tells `later` from `error`.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { GhorcClient, GhorcClientError } from "../ghorc-client.ts";
import { ghorcExe, runCli, runRequest, startMock, uniquePipe, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("a run sleeps the asked seconds, then succeeds", async () => {
  mock = await startMock();
  const { client } = mock;
  await client.expect("submit", runRequest("t1", 1));
  assert.equal((await client.expect("get", { project: "demo", run_id: "t1" })).run.state, "running");
  await new Promise((r) => setTimeout(r, 1300));
  const run = (await client.expect("get", { project: "demo", run_id: "t1" })).run;
  assert.equal(run.state, "finished");
  assert.deepEqual(run.outcome, { kind: "succeeded" });
  const took = Date.parse(run.finished_at) - Date.parse(run.started_at);
  assert.equal(took, 1000);
});

test("CLI: --request file, exit codes 0 / 1 / 2 / 75, one frame on stdout", async () => {
  mock = await startMock();
  const { pipe } = mock;
  const dir = await mkdtemp(join(tmpdir(), "ghorc-ts-"));
  try {
    const file = join(dir, "run.json");
    await writeFile(file, JSON.stringify(runRequest("f1", 60)));
    const ok = await runCli(["submit", "--request", file, "--json"], pipe);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout.trim().split("\n").length, 1);
    assert.equal(JSON.parse(ok.stdout).result.created, true);

    const missing = await runCli(["get", "--project", "demo", "--run-id", "zz", "--json"], pipe);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.stdout).error.code, "not_found");

    const usage = await runCli(["frobnicate", "--json"], pipe);
    assert.equal(usage.code, 2);
    assert.equal(usage.stdout, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const nobody = uniquePipe();
  const none = await runCli(["status", "--json"], nobody);
  assert.equal(none.code, 75);
  assert.equal(JSON.parse(none.stdout).error.code, "daemon_unavailable");
});

test("client: no daemon is `later`, a bad call is thrown, heartbeat and drain work", async () => {
  const lonely = new GhorcClient({ bin: ghorcExe, pipe: uniquePipe() });
  const r = await lonely.call("status");
  assert.equal(r.kind, "later");

  mock = await startMock();
  await assert.rejects(mock.client.call("frobnicate"), GhorcClientError);
  const hb = await mock.client.expect("heartbeat", { project: "demo", interval_s: 30, ready: 1, running: 0 });
  assert.match(hb.received_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal((await mock.client.status()).engines[0].state, "alive");
  const drain = await mock.client.expect("drain");
  assert.equal(drain.state, "draining");
  const refused = await mock.client.submit(runRequest("late", 1), { attempts: 2, delayMs: 10 });
  assert.equal(refused.kind, "later");
  assert.equal(refused.kind === "later" && refused.error.code, "draining");
});
