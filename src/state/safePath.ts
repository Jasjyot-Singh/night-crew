import { resolve, sep } from "node:path";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** An id that is safe as one file or directory name. */
export function safeId(value: string): string {
  if (!SAFE_ID.test(value) || value.includes("..")) {
    throw new Error(`Unsafe id: ${JSON.stringify(value)}`);
  }
  return value;
}

/** Windows paths do not tell upper from lower case. */
const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

/** `parts` resolved against `root`; throws unless the result stays inside `root`. */
export function within(root: string, ...parts: string[]): string {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (fold(target) !== fold(base) && !fold(target).startsWith(fold(prefix))) {
    throw new Error(`Path is outside ${base}: ${target}`);
  }
  return target;
}
