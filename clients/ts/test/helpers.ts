// Shared by the tests: every test starts its own ghorc-mockd on its own pipe.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { GhorcClient } from "../ghorc-client.ts";

const here = dirname(fileURLToPath(import.meta.url));
/** Where `cargo build` puts the binaries; `GHORC_BIN_DIR` overrides it. */
export const binDir = process.env.GHORC_BIN_DIR ?? join(here, "..", "..", "..", "rust", "target", "debug");
export const ghorcExe = join(binDir, "ghorc.exe");
export const mockdExe = join(binDir, "ghorc-mockd.exe");

let counter = 0;

export function uniquePipe(): string {
  return `\\\\.\\pipe\\ghorc-ts-${process.pid}-${counter++}-${randomBytes(4).toString("hex")}`;
}

export interface MockServer {
  pipe: string;
  client: GhorcClient;
  child: ChildProcess;
  stop(): Promise<void>;
}

/** Starts `ghorc-mockd` on a fresh pipe and waits until it listens. */
export async function startMock(options: string[] = []): Promise<MockServer> {
  const pipe = uniquePipe();
  const child = spawn(mockdExe, ["--pipe", pipe, "--lifetime-s", "120", ...options], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let err = "";
  child.stderr!.setEncoding("utf8").on("data", (d: string) => (err += d));
  await new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`ghorc-mockd did not start: ${err}`)), 5000);
    child.stdout!.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      if (out.includes(`ready ${pipe}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`ghorc-mockd exited with ${code}: ${err}`)));
  });
  child.removeAllListeners("exit");
  const stop = async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill();
    await gone;
  };
  return { pipe, client: new GhorcClient({ bin: ghorcExe, pipe }), child, stop };
}

/** A run request for the mock server: it "runs" by sleeping `sleepS` seconds. */
export function runRequest(runId: string, sleepS: number, extra: Record<string, unknown> = {}) {
  return {
    project: "demo",
    run_id: runId,
    cmd: ["mock:sleep", String(sleepS)],
    cwd: "C:/work/demo",
    timeout_s: 3600,
    ...extra,
  };
}

/** Runs the CLI directly: exit code and raw output. */
export function runCli(
  args: string[],
  pipe: string,
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(ghorcExe, args, {
      env: { ...process.env, GHORC_PIPE: pipe },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
}
