import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

const MAX_BYTES = 64 * 1024 * 1024;

/**
 * The MCP server is spawned by Zed with the project as its working directory,
 * so relative paths resolve the way the user expects. MERIDIAN_ROOT overrides
 * that if the extension settings pin a root explicitly.
 */
export function projectRoot(): string {
  return process.env.MERIDIAN_ROOT
    ? resolve(process.env.MERIDIAN_ROOT)
    : process.cwd();
}

export function resolveInProject(path: string): string {
  const root = projectRoot();
  const abs = isAbsolute(path) ? path : resolve(root, path);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `Refusing to read "${path}": it resolves outside the project root (${root}).`,
    );
  }
  return abs;
}

export function displayPath(abs: string): string {
  const rel = relative(projectRoot(), abs);
  return rel === "" ? abs : rel;
}

export async function readJson(path: string): Promise<{ data: unknown; abs: string; bytes: number }> {
  const abs = resolveInProject(path);
  const info = await stat(abs).catch(() => {
    throw new Error(`No such file: ${path}`);
  });
  if (!info.isFile()) throw new Error(`Not a file: ${path}`);
  if (info.size > MAX_BYTES) {
    throw new Error(
      `${displayPath(abs)} is ${(info.size / 1e6).toFixed(1)} MB, over the ${MAX_BYTES / 1e6} MB limit. ` +
        `Split it or point at a smaller extract.`,
    );
  }
  const text = await readFile(abs, "utf8");
  try {
    return { data: JSON.parse(text), abs, bytes: info.size };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${displayPath(abs)} is not valid JSON: ${msg}`);
  }
}
