import { delimiter, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { childEnv, runCommand } from "../src/integrations/exec.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
const node = (script: string, options = {}) =>
  runCommand(process.execPath, ["-e", script], { cwd: temp(), timeoutMs: 10_000, ...options });

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe("childEnv", () => {
  it("drops tokens, secrets and keys and keeps the rest", () => {
    const path = resolve("bin");
    const env = {
      PATH: path,
      USERPROFILE: "u",
      SONAR_TOKEN: "1",
      GITHUB_TOKEN: "2",
      GH_TOKEN: "3",
      TELEGRAM_BOT_TOKEN: "4",
      client_secret: "5",
      OPENAI_API_KEY: "6",
    };
    expect(childEnv(env)).toEqual({ PATH: path, USERPROFILE: "u" });
    expect(env.SONAR_TOKEN).toBe("1");
  });

  it.each(["PATH", "Path"])("keeps only the absolute entries of %s", (name) => {
    const [first, second] = [resolve("one"), resolve("two")];
    const value = [first, "", ".", "..", "node_modules/.bin", second, ""].join(delimiter);
    expect(childEnv({ [name]: value })).toEqual({ [name]: [first, second].join(delimiter) });
  });

  it("is what a child process gets by default", async () => {
    vi.stubEnv("SONAR_TOKEN", "leak");
    const result = await node("process.stdout.write(String(process.env.SONAR_TOKEN))");
    vi.unstubAllEnvs();
    expect(result.stdout).toBe("undefined");
  });
});

describe("runCommand", () => {
  it("returns output and a non-zero exit code without throwing", async () => {
    const result = await node("console.log('out'); console.error('err'); process.exit(3)");
    expect(result).toMatchObject({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("passes input and extra env", async () => {
    const script = "process.stdin.on('data', d => process.stdout.write(process.env.NC_X + d))";
    const result = await node(script, { input: "in", env: { NC_X: "env-" } });
    expect(result.stdout).toBe("env-in");
  });

  it("runs a command line through the shell", async () => {
    const result = await runCommand("node --version", [], {
      cwd: temp(),
      timeoutMs: 10_000,
      shell: true,
    });
    expect(result.stdout.trim()).toBe(process.version);
  });

  it("keeps only the last 1 MB of a stream", async () => {
    const result = await node("process.stdout.write('a'.repeat(3_000_000) + 'END')");
    expect(result.stdout).toHaveLength(1024 * 1024);
    expect(result.stdout.endsWith("aEND")).toBe(true);
  });

  it("kills the whole process tree on timeout", async () => {
    const script = [
      "const c = require('node:child_process')",
      ".spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
      "console.log(c.pid); setInterval(() => {}, 1000);",
    ].join("");
    const result = await node(script, { timeoutMs: 1500 });
    expect(result.timedOut).toBe(true);
    expect(result.code).not.toBe(0);
    const grandchild = Number(result.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    await vi.waitFor(() => expect(isAlive(grandchild)).toBe(false), { timeout: 5000 });
  }, 20_000);

  it("rejects when the binary cannot be started", async () => {
    await expect(
      runCommand("nightcrew-no-such-binary", [], { cwd: temp(), timeoutMs: 1000 }),
    ).rejects.toThrow("ENOENT");
  });
});
