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
import { parseArgs } from "node:util";
import { Type } from "typebox";

type Outcome = { success: boolean; message: string };

const SYSTEM_PROMPT = `You are an extremely fast coding agent. Working directory: ${process.cwd()}
Do the task in as few turns as possible: batch independent tool calls in parallel, never read a file you already have.
bash and python3 are available. For mechanical changes across many files, prefer a script.
When done, or if the task is unclear or too hard, call exit.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { check: { type: "string", short: "c", multiple: true, default: [] } },
  });
  const task = positionals.join(" ");
  const checks = values.check;
  if (task === "") {
    console.error('usage: junior [-c "check command"]... "task"');
    process.exit(2);
  }

  // The exit tool stores the model's final verdict here.
  let outcome: Outcome | null = null;
  function onExit(result: Outcome) {
    outcome = result;
  }

  const session = await startSession(checks, onExit);
  const startTime = performance.now();
  try {
    await session.prompt(buildPrompt(task, checks));

    // Cheap models sometimes stop without calling exit. Nudge them, at most twice.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (outcome !== null) break;
      await session.prompt("You stopped without calling exit. If the task is done, call exit now.");
    }
  } finally {
    session.dispose();
  }

  const seconds = (performance.now() - startTime) / 1000;
  log(`(${seconds.toFixed(1)}s)`);

  const final = outcome as Outcome | null;
  if (final === null) {
    console.log("junior: stopped without calling exit");
    process.exit(1);
  }
  console.log(final.message);
  process.exit(final.success ? 0 : 1);
}

/** The first message: the task, the checks it must pass, and the contents of any files it mentions. */
function buildPrompt(task: string, checks: string[]): string {
  const parts = [task];

  if (checks.length > 0) {
    const commands = checks.map((check) => `$ ${check}`).join("\n");
    parts.push(
      `exit(success) runs these checks and only accepts once they pass. Don't run them yourself:\n${commands}`,
    );
  }

  // Inlining mentioned files saves the round trips the model would spend reading them.
  for (const path of mentionedFiles(task)) {
    const contents = fs.readFileSync(path, "utf8");
    parts.push(`<file path="${path}">\n${contents}</file>`);
  }

  return parts.join("\n\n");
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

async function startSession(checks: string[], onExit: (outcome: Outcome) => void) {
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

  const { session } = await createAgentSession({
    cwd: process.cwd(),
    model,
    thinkingLevel: "low",
    modelRuntime,
    resourceLoader: emptyResourceLoader(),
    tools: ["read", "edit", "write", "bash", "exit"],
    customTools: [exitTool(checks, onExit)],
    sessionManager: SessionManager.inMemory(process.cwd()),
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 2 },
    }),
  });

  session.subscribe(printEvent);
  return session;
}

/**
 * The tool the model calls to finish. A successful exit is only accepted once every check passes;
 * otherwise the model gets the failing output back and keeps working.
 */
function exitTool(checks: string[], onExit: (outcome: Outcome) => void): ToolDefinition {
  let description = "End the task. success=true only if the task is fully done.";
  if (checks.length > 0) description += " The checks are then run and must pass.";
  description += " success=false to give up, with the reason in message.";

  return {
    name: "exit",
    label: "Exit",
    description,
    parameters: Type.Object({ success: Type.Boolean(), message: Type.String() }),
    async execute(_toolCallId, params: Outcome) {
      if (params.success) {
        const failure = runChecks(checks);
        if (failure !== null) {
          return { content: [{ type: "text", text: `Not done. ${failure}` }], details: {}, isError: true };
        }
      }
      onExit(params);
      return { content: [{ type: "text", text: "ok" }], details: {}, terminate: true };
    },
  };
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

// True while streamed model text hasn't ended with a newline yet.
let midLine = false;

/** Streams the model's text and logs each tool call to stderr. */
function printEvent(event: AgentSessionEvent) {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    const text = event.assistantMessageEvent.delta;
    process.stderr.write(text);
    midLine = !text.endsWith("\n");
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

/** Writes a dimmed line to stderr. */
function log(line: string) {
  process.stderr.write(`\x1b[2m${line}\x1b[0m\n`);
}

await main();
