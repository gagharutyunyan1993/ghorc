// (a) The reply to `submit` is lost; the client repeats the same request; one run, no second attempt.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("lost submit reply: retry with the same key finds the same record, no second attempt", async () => {
  mock = await startMock(["--drop-reply", "submit:1"]);
  const { client } = mock;

  const reply = await client.submit(runRequest("a1", 60), { attempts: 3, delayMs: 10 });
  assert.equal(reply.kind, "ok");
  assert.equal(reply.attempts, 2, "first call lost, second answered");
  if (reply.kind !== "ok") return;
  // created:false = the first submit had reached the daemon and made the record.
  assert.equal(reply.result.created, false);
  assert.equal(reply.result.run.state, "running");

  const list = await client.expect("list", { project: "demo" });
  assert.equal(list.runs.length, 1, "exactly one record");
  const events = await client.expect("events", { after: 0 });
  const started = events.events.filter((e: any) => e.kind === "run_started" && e.run_id === "a1");
  assert.equal(started.length, 1, "the run started once");
  const status = await client.status();
  assert.deepEqual(status.runs, { queued: 0, starting: 0, running: 1, silent: 0 });
});

test("without retries the lost reply is `later` / daemon_unavailable, and the repeat is the same record", async () => {
  mock = await startMock(["--drop-reply", "submit"]);
  const { client } = mock;
  const request = runRequest("a2", 60);

  const first = await client.submit(request, { attempts: 1 });
  assert.equal(first.kind, "later");
  if (first.kind !== "later") return;
  assert.equal(first.error.code, "daemon_unavailable");
  assert.equal(first.error.retry, "later");
  assert.equal((first.error.details as any).pipe, mock.pipe);

  const second = await client.submit(request, { attempts: 1 });
  assert.equal(second.kind, "ok");
  if (second.kind !== "ok") return;
  assert.equal(second.result.created, false);
  assert.equal((await client.expect("list", {})).runs.length, 1);
});
