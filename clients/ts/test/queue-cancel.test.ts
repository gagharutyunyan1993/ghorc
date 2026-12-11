// (e) Cancel of a queued run: cancelled without ever starting; the neighbour keeps running.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("cancel of a queued run: finished/cancelled, never started, neighbours unaffected", async () => {
  mock = await startMock(["--slots", "1"]);
  const { client } = mock;

  const a = await client.expect("submit", runRequest("a", 60));
  const b = await client.expect("submit", runRequest("b", 60));
  const c = await client.expect("submit", runRequest("c", 60));
  assert.equal(a.run.state, "running");
  assert.equal(b.run.state, "queued");
  assert.equal(b.run.wait_reason, "machine_slots");
  assert.equal(c.run.state, "queued");

  const cancelled = await client.cancel("demo", "b", "not needed");
  assert.equal(cancelled.kind, "ok");
  if (cancelled.kind !== "ok") return;
  const run = cancelled.result.run;
  assert.equal(run.state, "finished");
  assert.deepEqual(run.outcome, { kind: "cancelled", reason: "not needed" });
  assert.equal(run.started_at, undefined, "never started");
  assert.equal(run.pid, undefined);

  // The neighbour that runs is untouched, the one behind it still waits.
  assert.equal((await client.expect("get", { project: "demo", run_id: "a" })).run.state, "running");
  assert.equal((await client.expect("get", { project: "demo", run_id: "c" })).run.state, "queued");
  assert.equal((await client.status()).slots.used, 1);

  // Cancel is idempotent: the second call returns the record as it is.
  const again = await client.cancel("demo", "b");
  assert.equal(again.kind, "ok");
  if (again.kind === "ok") assert.deepEqual(again.result.run, run);

  // Cancelling the running one frees the slot for c, never for b.
  const stopped = await client.cancel("demo", "a");
  assert.equal(stopped.kind === "ok" && stopped.result.run.outcome.kind, "cancelled");
  assert.equal((await client.expect("get", { project: "demo", run_id: "c" })).run.state, "running");

  const events = (await client.expect("events", { after: 0 })).events;
  const forB = events.filter((e: any) => e.run_id === "b").map((e: any) => e.kind);
  assert.deepEqual(forB, ["run_queued", "run_finished"], "b was queued and cancelled, never started");
  const unknown = await client.cancel("demo", "nope");
  assert.equal(unknown.kind === "error" && unknown.error.code, "not_found");
});
