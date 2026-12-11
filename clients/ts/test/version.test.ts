// (c) Incompatible protocol version: "retry later", not a failure; nothing is executed.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { runCli, runRequest, startMock, type MockServer } from "./helpers.ts";

let mock: MockServer | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

test("another daemon version -> `later` (exit 75), hello still tells the version", async () => {
  mock = await startMock(["--proto", "2"]);
  const { client, pipe } = mock;

  const cli = await runCli(["submit", "--args", "-", "--json"], pipe, JSON.stringify(runRequest("c1", 5)));
  assert.equal(cli.code, 75);
  assert.equal(JSON.parse(cli.stdout).error.code, "version_mismatch");

  const reply = await client.submit(runRequest("c1", 5), { attempts: 3, delayMs: 10 });
  assert.equal(reply.kind, "later", "version_mismatch is `later`, not `error`");
  if (reply.kind !== "later") return;
  assert.equal(reply.attempts, 3, "retried the same request while waiting");
  assert.equal(reply.error.code, "version_mismatch");
  assert.equal(reply.error.retry, "later");
  assert.deepEqual(reply.error.details, { client_proto: 1, daemon_proto: 2 });

  for (const cmd of ["list", "status", "get"]) {
    const r = await client.call(cmd, { project: "demo", run_id: "c1" });
    assert.equal(r.kind, "later", cmd);
  }
  const hello = await client.hello();
  assert.equal(hello.proto, 2);
});
