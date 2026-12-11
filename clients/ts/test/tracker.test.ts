// RunTracker.poll does not throw on `not_found` (the run is skipped) or on `later` (the call is
// repeated after retryAfterMs; if the daemon stays away, the poll says `later` and the cursor
// stays). An oversize request is refused by the CLI and not repeated by `submit`.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { RunTracker, type Reply } from "../ghorc-client.ts";
import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

const later: Reply<never> = {
  kind: "later",
  error: { code: "daemon_unavailable", message: "away", retry: "later" },
};

test("poll: a run whose get is not_found is skipped, the others are refreshed", async () => {
  mock = await startMock(["--slots", "4"]);
  const { client } = mock;
  const tracker = new RunTracker(client, "demo", { retryAfterMs: 10 });
  await tracker.poll();
  await client.expect("submit", runRequest("gone", 60));
  await client.expect("submit", runRequest("kept", 60));
  const realGet = client.get.bind(client);
  client.get = async (project: string, runId: string) =>
    runId === "gone"
      ? { kind: "error", error: { code: "not_found", message: "no run", retry: "never" } }
      : realGet(project, runId);
  const polled = await tracker.poll();
  assert.equal(polled.later, undefined);
  assert.deepEqual(
    polled.events.map((e) => `${e.kind} ${e.run_id}`),
    ["run_started gone", "run_started kept"],
  );
  assert.equal(tracker.runs.has("demo/gone"), false, "skipped");
  assert.equal(tracker.runs.get("demo/kept")?.state, "running");
  assert.equal(tracker.cursor, 2);
});

test("poll: a tracked run whose get turns not_found is dropped from runs", async () => {
  mock = await startMock(["--slots", "4"]);
  const { client } = mock;
  await client.expect("submit", runRequest("gone", 60));
  const tracker = new RunTracker(client, "demo", { retryAfterMs: 10 });
  await tracker.poll();
  assert.equal(tracker.runs.get("demo/gone")?.state, "running", "known after the rebuild");
  await client.expect("cancel", { project: "demo", run_id: "gone" });
  const realGet = client.get.bind(client);
  client.get = async (project: string, runId: string) =>
    runId === "gone"
      ? { kind: "error", error: { code: "not_found", message: "no run", retry: "never" } }
      : realGet(project, runId);
  const polled = await tracker.poll();
  assert.equal(polled.later, undefined);
  assert.ok(polled.events.some((e) => e.run_id === "gone"));
  assert.equal(tracker.runs.has("demo/gone"), false, "stale record removed");
});

test("poll: get answering later is repeated after retryAfterMs, then the poll goes on", async () => {
  mock = await startMock(["--slots", "4"]);
  const { client } = mock;
  const tracker = new RunTracker(client, "demo", { retryAfterMs: 50, attempts: 3 });
  await tracker.poll();
  await client.expect("submit", runRequest("r1", 60));
  const realGet = client.get.bind(client);
  let calls = 0;
  client.get = async (project: string, runId: string) => (++calls < 3 ? later : realGet(project, runId));
  const started = Date.now();
  const polled = await tracker.poll();
  assert.equal(calls, 3, "two `later`, then ok");
  assert.ok(Date.now() - started >= 100, "waited retryAfterMs twice");
  assert.equal(polled.later, undefined);
  assert.equal(tracker.runs.get("demo/r1")?.state, "running");
  assert.equal(tracker.cursor, 1);
});

test("poll: a daemon that stays `later` gives `later` and keeps the cursor, the next poll catches up", async () => {
  mock = await startMock(["--slots", "4"]);
  const { client } = mock;
  const tracker = new RunTracker(client, "demo", { retryAfterMs: 10, attempts: 2 });
  await tracker.poll();
  await client.expect("submit", runRequest("r1", 60));
  const realGet = client.get.bind(client);
  client.get = async () => later;
  const away = await tracker.poll();
  assert.equal(away.later?.code, "daemon_unavailable");
  assert.deepEqual(away.events, []);
  assert.equal(tracker.cursor, 0, "cursor did not move");
  assert.equal(tracker.runs.has("demo/r1"), false);

  client.get = realGet;
  const back = await tracker.poll();
  assert.equal(back.later, undefined);
  assert.deepEqual(back.events.map((e) => e.kind), ["run_started"]);
  assert.equal(tracker.runs.get("demo/r1")?.state, "running");
  assert.equal(tracker.cursor, 1);
});

test("submit: a request over the frame is refused by the CLI, invalid_request, not repeated", async () => {
  mock = await startMock();
  const { client } = mock;
  const big = runRequest("big", 1, { task: "t".repeat(1024 * 1024 + 10) });
  const reply = await client.submit(big, { attempts: 5, delayMs: 10 });
  assert.equal(reply.kind, "error");
  assert.equal(reply.attempts, 1, "not repeated");
  if (reply.kind !== "error") return;
  assert.equal(reply.error.code, "invalid_request");
  assert.equal(reply.error.retry, "never");
  assert.deepEqual(reply.error.details, { field: "frame" });
  assert.equal((await client.expect("list", {})).runs.length, 0, "nothing reached the daemon");
});
