#!/usr/bin/env node
import {
  type AgentSessionEvent,
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Type } from "typebox";

type Outcome = { success: boolean; message: string };

const SYSTEM_PROMPT = `You are an extremely fast coding agent. Working directory: ${process.cwd()}
Do the task in as few turns as possible: batch independent tool calls in parallel, never read a file you already have. bash and python3 are available.
A reply without tool calls means the task is fully done: make it a one-line summary.
If you can't do the task (unclear, impossible, too hard), you must call give_up instead. Quickly check your results before submitting.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      check: { type: "string", short: "c", multiple: true, default: [] },
      "max-round-trips": { type: "string", short: "r" },
      verbose: { type: "boolean", short: "v", default: false },
    },
  });
  verbose = values.verbose;
  const task = positionals.join(" ");
  const checks = values.check;
  const maxRoundTrips = values["max-round-trips"] === undefined ? 20 : Number(values["max-round-trips"]);
  if (task === "" || !(maxRoundTrips >= 1)) {
    console.error(USAGE);
    process.exit(2);
  }

  // Why the run was cut short: the give_up tool's reason, or the round trip limit.
  let stopped: string | null = null;
  function onGiveUp(reason: string) {
    stopped = reason;
  }

  const session = await startSession(onGiveUp);
  let roundTrips = 0;
  session.subscribe((event) => {
    if (event.type === "turn_start" && ++roundTrips > maxRoundTrips) {
      stopped = `junior: round trip limit (${maxRoundTrips}) reached`;
      void session.abort();
    }
  });

  let outcome: Outcome;
  try {
    outcome = await run(session, buildPrompt(task, checks), checks, () => stopped);
  } finally {
    session.dispose();
  }

  const seconds = (performance.now() - startTime) / 1000;
  log(`(${seconds.toFixed(1)}s)`);
  // Failures go to stderr so they show even when only stdout is captured.
  if (outcome.success) console.log(outcome.message);
  else console.error(outcome.message);
  process.exit(outcome.success ? 0 : 1);
}

const USAGE = 'usage: junior [-p PATCH] [-c "check command"]... [-r max-round-trips] [-v] "task"';

const MAX_FINISH_ATTEMPTS = 5;

/**
 * Prompts until the model finishes, gives up or hits the round trip limit. A reply without tool calls is a finish attempt:
 * it's accepted once the checks pass, otherwise the failing output goes back to the model.
 */
async function run(session: Session, prompt: string, checks: string[], stopped: () => string | null): Promise<Outcome> {
  for (let attempt = 1; ; attempt++) {
    await session.prompt(prompt);

    const reason = stopped();
    if (reason !== null) return { success: false, message: reason };

    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || last.stopReason !== "stop") {
      const why = last?.role === "assistant" ? (last.errorMessage ?? last.stopReason) : "no reply";
      return { success: false, message: `junior: model stopped (${why})` };
    }

    const failure = runChecks(checks);
    const summary = session.getLastAssistantText()?.trim() || "done";
    if (failure === null) return { success: true, message: summary };
    if (attempt === MAX_FINISH_ATTEMPTS) return { success: false, message: `junior: checks still failing. ${failure}` };
    prompt = `Not done. ${failure}`;
  }
}

/** The first message: the task, the checks it must pass, and the contents of any files it mentions. */
function buildPrompt(task: string, checks: string[]): string {
  const parts = [task];

  // Listing the files up front saves the round trip the model would spend looking around.
  const files = fileList();
  if (files !== null) parts.push(`Files in the working directory:\n${files}`);

  if (checks.length > 0) {
    const commands = checks.map((check) => `$ ${check}`).join("\n");
    parts.push(
      `When you reply without tool calls, these checks are run and must pass. Don't run them yourself:\n${commands}`,
    );
  }

  // Inlining mentioned files saves the round trips the model would spend reading them.
  for (const path of mentionedFiles(task)) {
    const contents = fs.readFileSync(path, "utf8");
    parts.push(`<file path="${path}">\n${contents}</file>`);
  }

  return parts.join("\n\n");
}

const MAX_LISTED_FILES = 300;

/** The files git knows about (tracked, plus untracked but not ignored), or null outside a git repo. */
function fileList(): string | null {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const files = result.stdout.split("\n").filter((file) => file !== "");
  if (files.length === 0) return null;
  const listed = files.slice(0, MAX_LISTED_FILES).join("\n");
  const omitted = files.length - MAX_LISTED_FILES;
  return omitted > 0 ? `${listed}\n... and ${omitted} more (use find)` : listed;
}

/** Words in the task that are paths to existing files. */
function mentionedFiles(task: string): string[] {
  const words = new Set(task.match(/[\w./-]+/g) ?? []);
  const files: string[] = [];
  for (const word of words) {
    const looksLikePath = word.includes(".") || word.includes("/");
    if (looksLikePath && fs.statSync(word, { throwIfNoEntry: false })?.isFile()) {
      files.push(word);
    }
  }
  return files;
}

type Session = Awaited<ReturnType<typeof startSession>>;

async function startSession(onGiveUp: (reason: string) => void) {
  const modelRuntime = await ModelRuntime.create();
  const model = modelRuntime.getModel("openrouter", "openai/gpt-oss-120b");
  if (!model) {
    throw new Error("junior: model openrouter/openai/gpt-oss-120b not found");
  }
  // Only providers verified to handle gpt-oss tool results correctly, fastest first.
  // Amazon Bedrock, for one, drops tool results, so the model edits files it never saw.
  model.compat = {
    ...model.compat,
    openRouterRouting: { order: ["cerebras", "groq", "crusoe", "baseten"], allow_fallbacks: false },
  };

  const customTools = [giveUpTool(onGiveUp)];
  // Only when box keeps our writes (-p): otherwise there's no patch to show.
  const { BOX_GIT_DIR, BOX_BASE } = process.env;
  if (BOX_GIT_DIR && BOX_BASE) customTools.push(showPatchTool(BOX_GIT_DIR, BOX_BASE));

  const { session } = await createAgentSession({
    cwd: process.cwd(),
    model,
    thinkingLevel: "low",
    modelRuntime,
    resourceLoader: emptyResourceLoader(),
    tools: ["read", "edit", "write", "bash", "grep", "find", "give_up", ...customTools.map((tool) => tool.name)],
    customTools,
    sessionManager: SessionManager.inMemory(process.cwd()),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 2 },
    }),
  });

  session.subscribe(printEvent);
  return session;
}

/** The tool the model calls to abandon the task. Finishing is a reply without tool calls. */
function giveUpTool(onGiveUp: (reason: string) => void): ToolDefinition {
  return {
    name: "give_up",
    label: "Give up",
    description: "Abandon the task because it is unclear or too hard. Explain why in reason.",
    parameters: Type.Object({ reason: Type.String() }),
    async execute(_toolCallId, params: { reason: string }) {
      onGiveUp(params.reason);
      return { content: [{ type: "text", text: "ok" }], details: {}, terminate: true };
    },
  };
}

/** The tool that shows the model its changes so far: the patch box will save, as of now. */
function showPatchTool(gitDir: string, base: string): ToolDefinition {
  return {
    name: "show_patch",
    label: "Show patch",
    description:
      "Show the patch of all your changes so far (a git diff against the directory before the task started).",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: currentPatch(gitDir, base) || "(no changes)" }], details: {} };
    },
  };
}

// Scratch index and objects for currentPatch, since box's snapshot repo is read-only. Kept between calls.
let patchScratch: string | null = null;

/** Diffs box's snapshot (gitDir, tree base) against the working directory, like box does at the end. */
function currentPatch(gitDir: string, base: string): string {
  if (patchScratch === null) {
    patchScratch = fs.mkdtempSync(path.join(os.tmpdir(), "junior-patch-"));
    fs.mkdirSync(path.join(patchScratch, "objects"));
    // Starting from the snapshot's index saves rehashing files git can tell are unchanged.
    fs.copyFileSync(path.join(gitDir, "index"), path.join(patchScratch, "index"));
  }
  const env = {
    ...process.env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: process.cwd(),
    GIT_INDEX_FILE: path.join(patchScratch, "index"),
    GIT_OBJECT_DIRECTORY: path.join(patchScratch, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, "objects"),
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { encoding: "utf8", env });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
    return result.stdout;
  };
  git("add", "-A");
  return git("diff", "--cached", "--no-color", "--no-ext-diff", base);
}

/** Runs each check in order. Returns the output of the first one that fails, or null if all pass. */
function runChecks(checks: string[]): string | null {
  for (const check of checks) {
    log(`$ ${check}`);
    const result = spawnSync("sh", ["-c", check], { encoding: "utf8" });
    if (result.status !== 0) {
      const output = (result.stdout + result.stderr).slice(-4000);
      return `\`${check}\` failed (exit ${result.status}):\n${output}`;
    }
  }
  return null;
}

/** No extensions, skills, prompt templates or AGENTS.md: just our system prompt. */
function emptyResourceLoader(): ResourceLoader {
  return {
    getExtensions() {
      return { extensions: [], errors: [], runtime: createExtensionRuntime() };
    },
    getSkills() {
      return { skills: [], diagnostics: [] };
    },
    getPrompts() {
      return { prompts: [], diagnostics: [] };
    },
    getThemes() {
      return { themes: [], diagnostics: [] };
    },
    getAgentsFiles() {
      return { agentsFiles: [] };
    },
    getSystemPrompt() {
      return SYSTEM_PROMPT;
    },
    getSystemPromptSource() {
      return undefined;
    },
    getAppendSystemPrompt() {
      return [];
    },
    getAppendSystemPromptSources() {
      return [];
    },
    extendResources() {},
    async reload() {},
  };
}

// Set from -v: stream the model's reasoning and text, and log round trips, tool calls and checks to stderr.
let verbose = false;
// True while streamed model text hasn't ended with a newline yet.
let midLine = false;
// Each turn is one round trip to the model.
let turn = 0;
const startTime = performance.now();

/** Streams the model's reasoning and text, and logs each round trip and tool call to stderr, when verbose. */
function printEvent(event: AgentSessionEvent) {
  if (!verbose) return;
  if (event.type === "turn_start") {
    if (midLine) process.stderr.write("\n");
    midLine = false;
    turn++;
    const seconds = (performance.now() - startTime) / 1000;
    log(`── round trip ${turn} (${seconds.toFixed(1)}s) ──`);
    return;
  }

  if (event.type === "message_update") {
    const update = event.assistantMessageEvent;
    // Each text or reasoning block starts on its own line.
    if ((update.type === "text_start" || update.type === "thinking_start") && midLine) {
      process.stderr.write("\n");
      midLine = false;
    }
    if (update.type === "text_delta" || update.type === "thinking_delta") {
      // Reasoning is dim italic, to tell it apart from the reply and the log lines.
      process.stderr.write(update.type === "thinking_delta" ? `\x1b[2;3m${update.delta}\x1b[0m` : update.delta);
      midLine = !update.delta.endsWith("\n");
    }
    return;
  }

  if (midLine && (event.type === "message_end" || event.type === "tool_execution_start")) {
    process.stderr.write("\n");
    midLine = false;
  }

  if (event.type === "tool_execution_start") {
    const args = event.args;
    const summary = args.command ?? args.path ?? JSON.stringify(args);
    log(`→ ${event.toolName} ${oneLine(String(summary), 120)}`);
  }

  if (event.type === "tool_execution_end" && event.isError) {
    const text = event.result?.content?.[0]?.text ?? "";
    log(`  ✗ ${oneLine(String(text), 200)}`);
  }
}

function oneLine(text: string, maxLength: number): string {
  return text.replace(/\s+/g, " ").slice(0, maxLength);
}

/** Writes a dimmed line to stderr, when verbose. */
function log(line: string) {
  if (!verbose) return;
  process.stderr.write(`\x1b[2m${line}\x1b[0m\n`);
}

await main();
