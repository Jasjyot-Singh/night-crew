import { spawn, type ChildProcess } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";

export interface RunOptions {
  cwd: string;
  timeoutMs: number;
  /** Run `command` (a full command line) through the system shell. */
  shell?: boolean;
  input?: string;
  /** Added on top of `childEnv()`, the current environment without secrets. */
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

const SECRET_NAME = /(_TOKEN|_SECRET|_KEY)$/i;

/** Windows spells it `Path`. */
const PATH_NAME = /^path$/i;

/**
 * Empty and relative entries (like `.`) resolve against the working directory, which is a clone of
 * someone else's repository: a file there named `git` or `node` must never be picked up. The other
 * entries stay, so that Tirion, git, node and npm are still found (typescript:S4036).
 */
function fixedPath(value: string): string {
  return value
    .split(delimiter)
    .filter((entry) => isAbsolute(entry.replaceAll('"', "")))
    .join(delimiter);
}

/**
 * A copy of `env` without tokens, secrets and keys, and with only absolute `PATH` entries, safe to
 * hand to a child process.
 */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env)
      .filter(([name]) => !SECRET_NAME.test(name))
      .map(([name, value]) => [name, PATH_NAME.test(name) && value ? fixedPath(value) : value]),
  );
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
const isWindows = process.platform === "win32";
/** By its full path, so that `PATH` has no say in which program kills the tree. */
const TASKKILL = join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "taskkill.exe");

/** Keeps the last 1 MB of a stream: the end of a log is where the failure is. */
function createTail(): { push: (chunk: Buffer) => void; text: () => string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (size - chunks[0].length >= MAX_OUTPUT_BYTES) {
        size -= chunks[0].length;
        chunks.shift();
      }
    },
    text: () => Buffer.concat(chunks).subarray(-MAX_OUTPUT_BYTES).toString("utf8"),
  };
}

function killTree(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  const fallback = (error: unknown): void => {
    console.warn(`could not kill process tree ${pid}:`, error);
    child.kill("SIGKILL");
    // Survivors may hold the pipes open, which would keep the run from ever finishing.
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  if (isWindows) {
    spawn(TASKKILL, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" })
      .on("error", fallback)
      .on("exit", (code) => {
        if (code !== 0) fallback(`taskkill exited with ${code}`);
      });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    fallback(error);
  }
}

function start(command: string, args: string[], options: RunOptions): ChildProcess {
  const spawnOptions = {
    cwd: options.cwd,
    env: { ...childEnv(), ...options.env },
    // A process group of its own lets POSIX kill the whole tree.
    detached: !isWindows,
  };
  if (options.shell) {
    return spawn([command, ...args].join(" "), { ...spawnOptions, shell: true });
  }
  return spawn(command, args, spawnOptions);
}

/** Never rejects on a non-zero exit; rejects only when the process cannot be started. */
export function runCommand(
  command: string,
  args: string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const stdout = createTail();
    const stderr = createTail();
    let timedOut = false;
    const child = start(command, args, options);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);

    child.stdout?.on("data", stdout.push);
    child.stderr?.on("data", stderr.push);
    // A child may exit without reading its input; that is not a failure of the run.
    child.stdin?.on("error", (error) => console.warn(`stdin of ${command}: ${error.message}`));
    child.stdin?.end(options.input);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout: stdout.text(),
        stderr: stderr.text(),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });
  });
}
