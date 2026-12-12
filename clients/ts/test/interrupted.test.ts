// (f) The daemon restarted while a run was going: the run is `finished` / `interrupted`, and ghorc
// starts nothing again (protocol, sections 5.3 and 5.4). The mock cannot restart with its records,
// so the replies after the restart are put into the client by hand, on top of a run of the mock.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { RunTracker, type GhorcEvent, type Run } from "../ghorc-client.ts";
import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

for (const reason of ["daemon_stopped", "daemon_restart"]) {
  test(`interrupted (${reason}): the tracker gets the final outcome and submits nothing again`, async () => {
    mock = await startMock();
    const { client } = mock;
    await client.expect("submit", runRequest("i1", 60));
    const tracker = new RunTracker(client, "demo");
    await tracker.poll();
    const before = tracker.runs.get("demo/i1")!;
    assert.equal(before.state, "running");
    const seq = tracker.cursor! + 1;

    const outcome = { kind: "interrupted", reason };
    const finished: Run = { ...before, state: "finished", outcome };
    const event: GhorcEvent = { seq, kind: "run_finished", project: "demo", run_id: "i1", outcome };
    client.events = async () => ({
      kind: "ok",
      result: { events: [event], oldest_seq: 1, latest_seq: seq, epoch: tracker.epoch! },
    });
    client.get = async () => ({ kind: "ok", result: { run: finished } });
    client.submit = async () => assert.fail("following a run never submits");

    const polled = await tracker.poll();
    assert.equal(polled.rebuilt, false);
    assert.deepEqual(polled.events, [event]);
    assert.equal(tracker.runs.get("demo/i1")?.state, "finished");
    assert.deepEqual(tracker.runs.get("demo/i1")?.outcome, outcome);
    assert.equal(tracker.cursor, seq);
  });
}
