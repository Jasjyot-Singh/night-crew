import { spawn, type ChildProcess } from "node:child_process";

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

/** A copy of `env` without tokens, secrets and keys, safe to hand to a child process. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)));
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
const isWindows = process.platform === "win32";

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
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" })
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
