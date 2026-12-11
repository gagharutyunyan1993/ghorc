// (d) Stale event number: `cursor_expired`, the client rebuilds its state through `list`.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { RunTracker } from "../ghorc-client.ts";
import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("expired cursor -> tracker rebuilds from list and goes on with as_of_seq", async () => {
  mock = await startMock(["--slots", "4", "--event-window", "3"]);
  const { client } = mock;

  // An instant run makes two events (run_started, run_finished): seq 1 and 2.
  await client.expect("submit", runRequest("d0", 0));
  const tracker = new RunTracker(client, "demo");
  assert.deepEqual(await tracker.poll(), { events: [], rebuilt: true }, "first poll builds the state");
  assert.equal(tracker.cursor, 2);
  assert.equal(tracker.rebuilds, 1);

  // Six more events; the window keeps three: seq 6..8 remain, cursor 2 is gone.
  for (const id of ["d1", "d2", "d3"]) await client.expect("submit", runRequest(id, 0));
  const raw = await client.events(2);
  assert.equal(raw.kind, "error");
  if (raw.kind !== "error") return;
  assert.equal(raw.error.code, "cursor_expired");
  assert.equal(raw.error.retry, "never");
  const { oldest_seq, latest_seq, epoch } = raw.error.details as Record<string, unknown>;
  assert.deepEqual({ oldest_seq, latest_seq }, { oldest_seq: 6, latest_seq: 8 });
  assert.equal(epoch, tracker.epoch, "same database, the cursor fell out of the window");

  const polled = await tracker.poll();
  assert.equal(polled.rebuilt, true);
  assert.equal(tracker.rebuilds, 2);
  assert.equal(tracker.cursor, 8, "continues from as_of_seq of the list");
  assert.deepEqual([...tracker.runs.keys()].sort(), ["demo/d0", "demo/d1", "demo/d2", "demo/d3"]);
  assert.ok([...tracker.runs.values()].every((r) => r.state === "finished" && r.outcome.kind === "succeeded"));

  // From here on the events are incremental again: no rebuild.
  await client.expect("submit", runRequest("d4", 60));
  const next = await tracker.poll();
  assert.equal(next.rebuilt, false);
  assert.deepEqual(
    next.events.map((e) => e.kind),
    ["run_started"],
  );
  assert.equal(tracker.cursor, 9);
  assert.equal(tracker.runs.get("demo/d4")?.state, "running");
  assert.equal(tracker.rebuilds, 2);
});

test("a cursor ahead of the daemon (database recreated) is expired as well", async () => {
  mock = await startMock();
  const r = await mock.client.events(500);
  assert.equal(r.kind, "error");
  if (r.kind !== "error") return;
  assert.equal(r.error.code, "cursor_expired");
  assert.equal((await mock.client.events(0)).kind, "ok", "after: 0 never expires");
});

test("a cursor of another database (epoch) is rebuilt even when its number still fits", async () => {
  mock = await startMock(["--slots", "4"]);
  const { client } = mock;
  await client.expect("submit", runRequest("e0", 0));
  const tracker = new RunTracker(client, "demo");
  await tracker.poll();
  assert.equal(tracker.cursor, 2);
  // Another daemon database with as many events: the number alone would not tell.
  await mock.stop();
  mock = await startMock(["--slots", "4"]);
  tracker.client = mock.client;
  await mock.client.expect("submit", runRequest("x0", 0));
  await mock.client.expect("submit", runRequest("x1", 0));
  const polled = await tracker.poll();
  assert.equal(polled.rebuilt, true);
  assert.deepEqual([...tracker.runs.keys()].sort(), ["demo/x0", "demo/x1"]);
});
