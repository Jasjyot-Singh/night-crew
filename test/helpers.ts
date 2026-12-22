import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";

/** A fresh temp directory for each test, removed afterwards. */
export function useTempDir(): () => string {
  let dir = "";
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "nightcrew-")));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return () => dir;
}

/** `useTempDir` as the working directory too: writes outside the working directory are refused. */
export function useTempCwd(): () => string {
  let previous = "";
  const temp = useTempDir();
  beforeEach(() => {
    previous = process.cwd();
    process.chdir(temp());
  });
  // Vitest runs `afterEach` hooks last first: the directory is left before it is removed.
  afterEach(() => {
    process.chdir(previous);
  });
  return temp;
}
