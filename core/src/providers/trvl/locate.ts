// Finds the trvl binary on PATH (TIP-211, M2-CEO-16 item 1). It reads the file system and starts
// no process. process.ts runs the absolute path that this file finds, so the operating system
// never searches for the command itself.
//
// The rules:
// 1. Walk the PATH entries in order. Skip an empty entry, ".", a relative entry and the current
//    folder. On Windows a path counts as absolute only with a drive letter (`C:\`) or as a UNC
//    path (`\\server\share`). So a `trvl.exe` planted in the current folder never runs.
// 2. On POSIX, skip a folder that the group or other users can write to (mode bits 0o022), and a
//    file that they can write to or that is not executable.
// 3. The file name is `trvl.exe` on Windows and `trvl` elsewhere.
import { statSync } from "node:fs";
import path from "node:path";

/** What the lookup needs to know about one path. */
export interface FileStat {
  readonly mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** Reads one path, or gives undefined when it does not exist or cannot be read. */
export type StatFn = (file: string) => FileStat | undefined;

/** The inputs of one lookup. Tests give their own view of the file system. */
export interface LocateInput {
  readonly platform: NodeJS.Platform;
  /** The current folder of the server. */
  readonly cwd: string;
  /** The PATH value, or undefined when it is not set. */
  readonly pathValue: string | undefined;
  readonly stat: StatFn;
}

/** Write bits of the group and of other users. */
const SHARED_WRITE = 0o022;

/** Execute bits of the owner, the group and other users. */
const EXECUTE = 0o111;

/** A Windows path with a drive letter (`C:\`), or a UNC path (`\\server\share`). */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/** The file name of the trvl binary on `platform`. */
export function trvlFileName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "trvl.exe" : "trvl";
}

/** The real file system view: `fs.statSync`, or undefined when the path cannot be read. */
export const nodeStat: StatFn = (file) => {
  try {
    return statSync(file);
  } catch {
    return undefined;
  }
};

/** True when POSIX mode bits let the group or other users write. */
function sharedWrite(stat: FileStat): boolean {
  return (stat.mode & SHARED_WRITE) !== 0;
}

/** The absolute path of the trvl binary, or undefined when no safe PATH folder holds it. */
export function findTrvl(input: LocateInput): string | undefined {
  const windows = input.platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const isAbsolute = (entry: string): boolean => (windows ? WINDOWS_ABSOLUTE.test(entry) : paths.isAbsolute(entry));
  // Windows folder names do not depend on case.
  const fold = (entry: string): string => (windows ? paths.normalize(entry).toLowerCase() : paths.normalize(entry)).replace(/[\\/]+$/, "");
  const cwd = fold(input.cwd);
  for (const entry of (input.pathValue ?? "").split(paths.delimiter)) {
    if (entry === "" || entry === "." || !isAbsolute(entry) || fold(entry) === cwd) {
      continue;
    }
    const folder = input.stat(entry);
    if (folder?.isDirectory() !== true || (!windows && sharedWrite(folder))) {
      continue;
    }
    const file = paths.join(entry, trvlFileName(input.platform));
    const found = input.stat(file);
    if (found?.isFile() !== true || (!windows && (sharedWrite(found) || (found.mode & EXECUTE) === 0))) {
      continue;
    }
    return file;
  }
  return undefined;
}

/**
 * Makes a lookup that runs `find` once and then gives the same answer, so the binary is found
 * once per server start (M2-CEO-16). A trvl installed later needs a new session.
 */
export function onceOnly(find: (pathValue: string | undefined) => string | undefined): (pathValue: string | undefined) => string | undefined {
  let found: { readonly path: string | undefined } | undefined;
  return (pathValue) => {
    found ??= { path: find(pathValue) };
    return found.path;
  };
}

/** The lookup of the server: the real platform, folder and file system, once per start. */
export const locateTrvl = onceOnly((pathValue) => findTrvl({ platform: process.platform, cwd: process.cwd(), pathValue, stat: nodeStat }));
