// (b) Same key and same content: the same record. Same key, other content: `conflict`.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("same key, same content -> same record; other content -> conflict, record unchanged", async () => {
  mock = await startMock();
  const { client } = mock;

  const first = await client.submit(runRequest("b1", 60));
  assert.equal(first.kind, "ok");
  if (first.kind !== "ok") return;
  assert.equal(first.result.created, true);

  // Same content in another key order: the same canonical JSON.
  const same = await client.submit({
    timeout_s: 3600,
    cwd: "C:/work/demo",
    cmd: ["mock:sleep", "60"],
    run_id: "b1",
    project: "demo",
  });
  assert.equal(same.kind, "ok");
  if (same.kind !== "ok") return;
  assert.equal(same.result.created, false);
  assert.deepEqual(same.result.run, first.result.run);

  // An explicit default is another request: the fingerprint takes the request as sent.
  const explicit = await client.submit(runRequest("b1", 60, { priority: 0 }));
  assert.equal(explicit.kind === "error" && explicit.error.code, "conflict");

  const other = await client.submit(runRequest("b1", 60, { timeout_s: 10 }));
  assert.equal(other.kind, "error", "conflict is final, not `later`");
  if (other.kind !== "error") return;
  assert.equal(other.error.code, "conflict");
  assert.equal(other.error.retry, "never");
  assert.equal(other.attempts, 1, "a final error is not retried");
  assert.deepEqual(other.error.details, {
    project: "demo",
    run_id: "b1",
    fingerprint: first.result.run.fingerprint,
  });

  const got = await client.get("demo", "b1");
  assert.equal(got.kind, "ok");
  if (got.kind !== "ok") return;
  assert.equal(got.result.run.timeout_s, 3600, "the stored request did not change");
  assert.equal((await client.expect("list", {})).runs.length, 1);
});
