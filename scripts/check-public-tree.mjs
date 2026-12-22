#!/usr/bin/env node
// REL-002: check that the public tree is self-contained and holds no personal data.
//
// The public repository holds every tracked file except the private set:
// plan/, ops/, research/ and COMPANY.md. This script reads every other tracked
// file and fails when one of them:
//
// 1. refers to a private path: plan/, ops/ or research/ at the start of a path,
//    COMPANY.md, MASTER_PLAN or DECISIONS.md (this script names the private set,
//    so rules 1 and 3 skip it);
// 2. holds a forbidden token. The tokens are personal or machine-specific, so this
//    file stores only their SHA-256 hashes (lower-case text), not the tokens;
// 3. holds "@gmail.com";
// 4. holds a Windows profile path (C:\Users\<name> or C:/Users/<name>) whose
//    <name> is not a placeholder or a test canary;
// 5. has a relative Markdown link to a file that is not in the public tree.
//
// The plugin zip holds everything on disk under plugin/ and .claude-plugin/. So the
// script also reads the files there that git does not track (new or ignored files),
// with the same rules. plugin/evals/ holds no internal notes and is not excluded.
//
// ALLOWED lists the few known matches that are not personal data, each with a reason.
//
// Usage: node scripts/check-public-tree.mjs
// Exit code 0 when every check passes, 1 when a check fails.
// No npm dependencies. Needs git on PATH.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = "scripts/check-public-tree.mjs";

/** True for a path in the private set, which the public repository does not hold. */
function isPrivate(path) {
  return /^(plan|ops|research)\//.test(path) || path === "COMPANY.md";
}

// "plan/", "ops/" or "research/" where a path starts: not after a letter, a digit,
// "_", ".", "/", "-" or "@". So "src/ledger/ops/" and "../ops/support.js" pass.
const PRIVATE_PATH = /(?<![\w./@-])(?:plan|ops|research)\/|\bCOMPANY\.md\b|MASTER_PLAN|\bDECISIONS\.md\b/g;

// Forbidden tokens, matched without regard to case: [length, first letter, SHA-256].
const FORBIDDEN_TOKENS = [
  [8, "v", "95ae30a78a1b0ed7988018b11fdc12a5b2b489d2722147a9d22054f912a7259b"],
  [17, "c", "fe8ab495b93da5a8cac46f1dbdca460b645d77f2db504d3477322c3561783215"],
];

const GMAIL = /@gmail\.com/gi;

// A Windows profile path and the profile folder name after it.
const WINDOWS_PROFILE = /[a-z]:(?:\\|\/)+Users(?:\\|\/)+([^\\/\s"'`)\]]+)/gi;
// Profile folder names that are placeholders or test canaries, not a real person.
const PLACEHOLDER_PROFILE =
  /^(?:x|someone|public|default|user|username|%username%|name|you|\.\.\.|…|<[^>]*>|\$\{[^}]*\}|canary[\w-]*)$/i;

// Known matches that are not personal data: [file, rule, exact matched line text, reason].
const ALLOWED = [
  [
    "plugin/dist/tipster-core.mjs",
    "gmail",
    "(*! ws. MIT License. Einar Otto Stangvik <einaros@gmail.com> *)",
    "license notice of the bundled ws package, which must stay",
  ],
  [
    "core/test/scrub-fixture.test.ts",
    "gmail",
    '"@gmail.com",',
    "a domain fragment that tests the scrubber, not an address",
  ],
];

function isAllowed(file, rule, line) {
  return ALLOWED.some(([f, r, text]) => f === file && r === rule && line.trim() === text);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Yields each forbidden token hit in `lower` (lower-case text) as a character index. */
function* forbiddenHits(lower) {
  for (const [length, first, hash] of FORBIDDEN_TOKENS) {
    let at = lower.indexOf(first);
    while (at !== -1) {
      if (sha256(lower.slice(at, at + length)) === hash) yield at;
      at = lower.indexOf(first, at + 1);
    }
  }
}

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
  .split("\0")
  .filter((path) => path !== "");
const publicFiles = tracked.filter((path) => !isPrivate(path));
const publicSet = new Set(publicFiles);
const publicDirs = new Set();
for (const path of publicFiles) {
  for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) publicDirs.add(dir);
}

// The plugin zip holds everything on disk under these folders, tracked or not.
const ZIP_ROOTS = ["plugin", ".claude-plugin"];

/** Lists every file on disk under `dir` (a repo-relative POSIX path). */
function walk(dir) {
  const files = [];
  let entries;
  try {
    entries = readdirSync(join(repoRoot, dir), { withFileTypes: true });
  } catch {
    return files; // The folder does not exist.
  }
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

// Zip files that git does not track (new or ignored). The tracked ones are in publicFiles.
const untrackedZipFiles = ZIP_ROOTS.flatMap(walk).filter((path) => !publicSet.has(path));
const scanFiles = [...publicFiles, ...untrackedZipFiles];

const failures = [];

function fail(file, text, index, rule, detail) {
  const lineNo = text.slice(0, index).split("\n").length;
  const line = text.split("\n")[lineNo - 1] ?? "";
  if (isAllowed(file, rule, line)) return;
  failures.push(`${file}:${lineNo}: ${detail}`);
}

// Markdown link targets: [text](target) and [label]: target.
const MD_LINK = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)|^\s*\[[^\]]+\]:\s*(\S+)/gm;

function checkLinks(file, text) {
  for (const match of text.matchAll(MD_LINK)) {
    const target = match[1] ?? match[2];
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
    const pathPart = decodeURIComponent(target.split("#")[0]);
    if (pathPart === "") continue;
    const resolved = posix.normalize(posix.join(posix.dirname(file), pathPart)).replace(/\/$/, "");
    if (!publicSet.has(resolved) && !publicDirs.has(resolved)) {
      fail(file, text, match.index, "link", `link to "${target}" does not resolve in the public tree`);
    }
  }
}

for (const file of scanFiles) {
  let buffer;
  try {
    buffer = readFileSync(join(repoRoot, file));
  } catch {
    continue; // Deleted in the working tree but still in the index.
  }
  if (buffer.includes(0)) continue; // Binary file.
  const text = buffer.toString("utf8").replace(/\r\n/g, "\n");

  // This script names the private set and "@gmail.com", so rules 1 and 3 skip it.
  for (const match of file === SELF ? [] : text.matchAll(PRIVATE_PATH)) {
    fail(file, text, match.index, "private", `refers to the private path "${match[0]}"`);
  }
  for (const at of forbiddenHits(text.toLowerCase())) {
    fail(file, text, at, "token", "holds a forbidden personal or machine-specific token");
  }
  for (const match of file === SELF ? [] : text.matchAll(GMAIL)) {
    fail(file, text, match.index, "gmail", 'holds "@gmail.com"');
  }
  for (const match of text.matchAll(WINDOWS_PROFILE)) {
    if (!PLACEHOLDER_PROFILE.test(match[1])) {
      fail(file, text, match.index, "profile", `holds a Windows profile path with the name "${match[1]}"`);
    }
  }
  if (file.endsWith(".md")) checkLinks(file, text);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  console.error(`${failures.length} problem(s) in ${scanFiles.length} files.`);
  process.exit(1);
}
console.log(`ok: ${publicFiles.length} public files refer to no private path and hold no personal data.`);
console.log(
  `ok: the plugin zip folders (${ZIP_ROOTS.join(", ")}) hold no such data, including ${untrackedZipFiles.length} untracked file(s).`,
);
console.log("ok: every relative Markdown link resolves without plan/, ops/, research/ and COMPANY.md.");
