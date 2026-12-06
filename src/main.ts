import { spawnSync } from "node:child_process";
import fs, { mkdirSync } from "node:fs";
import path from "node:path";

// const CONFIG_DIR = path.resolve("~/.config/junior/");
const CONFIG_DIR = path.resolve("~/.config/junior/");

const fail = (msg?: string): never => {
  throw new Error(msg);
};
const slugify = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export async function box(directory: string, command: string, patchPath: string | null) {
  directory = path.resolve(directory);

  if (patchPath) patchPath = path.resolve(patchPath);

  const sessionDir = path.resolve(
    CONFIG_DIR,
    "sessions",
    slugify(new Date().toISOString()) + "--" + crypto.randomUUID().slice(0, 6),
  );

  if (!fs.existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });

  // try {
  const scratchPadDir = path.resolve(sessionDir, "scratchpad");
  if (!fs.existsSync(scratchPadDir)) mkdirSync(scratchPadDir, { recursive: true });

  const internalDiffPath = path.join(scratchPadDir, "___diff.patch");

  if (patchPath) {
    command += ` && git diff --no-index "/tmp/original" "${directory}" >> "${internalDiffPath}"`;
  }

  // prettier-ignore
  const executionResult = spawnSync(
    "bwrap",
    ["--dev-bind", "/", "/",
      "--overlay-src", directory,
      "--tmp-overlay", directory,
      "--bind", scratchPadDir, scratchPadDir,
      "--chdir", directory,
      "--ro-bind", directory, "/tmp/original",
      "sh", "-c", command],
    { encoding: "utf8" },
  );

  if (executionResult.error) {
    process.exitCode = 1;
    throw executionResult.error;
  }

  if (patchPath) {
    fs.renameSync(internalDiffPath, patchPath);
  }

  // } finally {
  //   fs.rmSync(sessionDir, { recursive: true });
  // }
}

box("./test", "echo $(pwd) >> hello_world.txt", "./diff.patch");
