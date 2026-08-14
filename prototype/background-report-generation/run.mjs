#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "results");
await mkdir(resultsDir, { recursive: true });

const dailySchema = JSON.parse(await readFile(join(here, "daily.schema.json"), "utf8"));
const weeklySchema = JSON.parse(await readFile(join(here, "weekly.schema.json"), "utf8"));

const dailyPrompt = `Generate a Chinese daily report from only these facts. Do not use tools or inspect files.
Date: 2026-08-14
- Implemented idempotent source-session inclusion.
- Added regression coverage; 18 tests passed.
- Risk: authentication expiry recovery is undecided.`;

const weeklyPrompt = `Generate a Chinese weekly report from only these confirmed daily facts. Do not use tools or inspect files.
Week: 2026-08-10 through 2026-08-16
- Monday: defined the personal log library boundary.
- Thursday: implemented idempotent inclusion; 18 tests passed.
- Friday: background generation authentication recovery remains a risk.`;

const stamp = new Date().toISOString().replaceAll(":", "-");
const summary = { recorded_at: new Date().toISOString(), codex_version: null, probes: [] };

function runProcess(command, args, { onJson, stopWhen } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: here, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    let stopped = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout.push(chunk);
      for (const line of chunk.split("\n").filter(Boolean)) {
        try {
          const event = JSON.parse(line);
          onJson?.(event);
          if (!stopped && stopWhen?.(event)) {
            stopped = true;
            child.kill("SIGTERM");
          }
        } catch {}
      }
    });
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("close", (code, signal) => resolve({ code, signal, stdout: stdout.join(""), stderr: stderr.join("") }));
  });
}

function validate(kind, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (kind === "daily") {
    return typeof value.date === "string" && Array.isArray(value.work_items) &&
      value.work_items.every((item) => typeof item.work === "string" && typeof item.result === "string") &&
      typeof value.draft === "string" && Object.keys(value).length === 3;
  }
  const keys = ["completed", "progress", "risks", "next_week", "reflection"];
  return typeof value.week === "string" && keys.every((key) => Array.isArray(value[key]) && value[key].every((item) => typeof item === "string")) && Object.keys(value).length === 6;
}

function count(values) {
  return Object.fromEntries([...new Set(values)].map((value) => [value, values.filter((item) => item === value).length]));
}

async function execGeneration(kind, prompt, schemaFile) {
  const events = [];
  const outputFile = join(resultsDir, `${stamp}-exec-${kind}-output.json`);
  const result = await runProcess("codex", [
    "exec", "--ephemeral", "--json", "--sandbox", "read-only",
    "-c", "approval_policy=\"never\"", "--output-schema", schemaFile,
    "--output-last-message", outputFile, prompt,
  ], { onJson: (event) => events.push(event) });
  let output = null;
  try { output = JSON.parse(await readFile(outputFile, "utf8")); } catch {}
  await writeFile(join(resultsDir, `${stamp}-exec-${kind}.jsonl`), result.stdout);
  return {
    interface: "codex exec --ephemeral --json",
    case: `${kind} structured generation`,
    outcome: result.code === 0 && validate(kind, output) ? "passed" : "failed",
    exit_code: result.code,
    signal: result.signal,
    event_counts: count(events.map((event) => event.type)),
    schema_valid: validate(kind, output),
  };
}

async function execCancellation() {
  const events = [];
  const result = await runProcess("codex", [
    "exec", "--ephemeral", "--json", "--sandbox", "read-only",
    "-c", "approval_policy=\"never\"",
    "Use the shell tool to run `sleep 30`, then reply with the word done. Do not perform any other action.",
  ], {
    onJson: (event) => events.push(event),
    stopWhen: (event) => event.type === "turn.started",
  });
  return {
    interface: "codex exec --ephemeral --json",
    case: "cancellation",
    outcome: result.signal === "SIGTERM" ? "passed" : "failed",
    mechanism: "terminate child process",
    exit_code: result.code,
    signal: result.signal,
    event_counts: count(events.map((event) => event.type)),
  };
}

async function execFailure() {
  const events = [];
  const result = await runProcess("codex", [
    "exec", "--ephemeral", "--json", "--model", "definitely-not-a-model",
    "--sandbox", "read-only", "-c", "approval_policy=\"never\"",
    "Return the word test.",
  ], { onJson: (event) => events.push(event) });
  return {
    interface: "codex exec --ephemeral --json",
    case: "failure signaling",
    outcome: result.code !== 0 && events.some((event) => event.type === "turn.failed" || event.type === "error") ? "passed" : "failed",
    exit_code: result.code,
    event_counts: count(events.map((event) => event.type)),
  };
}

class AppServerClient {
  constructor() {
    this.child = spawn("codex", ["app-server", "--stdio"], { cwd: here, stdio: ["pipe", "pipe", "pipe"] });
    this.pending = new Map();
    this.listeners = new Set();
    this.events = [];
    this.nextId = 1;
    this.stderr = [];
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => this.stderr.push(chunk));
    const lines = readline.createInterface({ input: this.child.stdout });
    lines.on("line", (line) => {
      const message = JSON.parse(line);
      this.events.push(message);
      if (message.id != null && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.id != null && message.method) {
        this.send({ id: message.id, result: { decision: "cancel" } });
      }
      for (const listener of this.listeners) listener(message);
    });
  }

  send(message) { this.child.stdin.write(`${JSON.stringify(message)}\n`); }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ method, id, params });
    });
  }

  waitFor(predicate, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.listeners.delete(listener); reject(new Error("event timeout")); }, timeoutMs);
      const listener = (message) => {
        if (predicate(message)) {
          clearTimeout(timer);
          this.listeners.delete(listener);
          resolve(message);
        }
      };
      this.listeners.add(listener);
    });
  }

  close() { this.child.kill("SIGTERM"); }
}

async function startAppServer() {
  const client = new AppServerClient();
  await client.request("initialize", { clientInfo: { name: "journal_editor_prototype", title: "Journal Editor Prototype", version: "0.1.0" } });
  client.send({ method: "initialized", params: {} });
  return client;
}

async function appServerGeneration(client, kind, prompt, schema) {
  const started = await client.request("thread/start", {
    cwd: here,
    ephemeral: true,
    approvalPolicy: "never",
    sandbox: "read-only",
  });
  const before = client.events.length;
  const turn = await client.request("turn/start", {
    threadId: started.thread.id,
    input: [{ type: "text", text: prompt }],
    outputSchema: schema,
  });
  const completed = await client.waitFor((message) => message.method === "turn/completed" && message.params?.turn?.id === turn.turn.id);
  const events = client.events.slice(before);
  const message = [...events].reverse().find((event) => event.method === "item/completed" && event.params?.item?.type === "agentMessage");
  let output = null;
  try { output = JSON.parse(message?.params?.item?.text); } catch {}
  return {
    interface: "codex app-server --stdio",
    case: `${kind} structured generation`,
    outcome: completed.params.turn.status === "completed" && validate(kind, output) ? "passed" : "failed",
    turn_status: completed.params.turn.status,
    event_counts: count(events.map((event) => event.method).filter(Boolean)),
    schema_valid: validate(kind, output),
    ephemeral: started.thread.ephemeral,
    approval_policy: started.approvalPolicy,
    sandbox_policy_requested: "read-only",
  };
}

async function appServerCancellation(client) {
  const started = await client.request("thread/start", { cwd: here, ephemeral: true, approvalPolicy: "never", sandbox: "read-only" });
  const turn = await client.request("turn/start", {
    threadId: started.thread.id,
    input: [{ type: "text", text: "Use the shell tool to run `sleep 30`, then reply with the word done. Do not perform any other action." }],
  });
  await client.waitFor((message) => message.method === "item/started" && message.params?.turnId === turn.turn.id && message.params?.item?.type === "commandExecution");
  await client.request("turn/interrupt", { threadId: started.thread.id, turnId: turn.turn.id });
  const completed = await client.waitFor((message) => message.method === "turn/completed" && message.params?.turn?.id === turn.turn.id);
  return {
    interface: "codex app-server --stdio",
    case: "cancellation",
    outcome: completed.params.turn.status === "interrupted" ? "passed" : "failed",
    mechanism: "turn/interrupt",
    turn_status: completed.params.turn.status,
  };
}

async function appServerFailure(client) {
  try {
    const started = await client.request("thread/start", { cwd: here, ephemeral: true, model: "definitely-not-a-model", approvalPolicy: "never", sandbox: "read-only" });
    const turn = await client.request("turn/start", {
      threadId: started.thread.id,
      input: [{ type: "text", text: "Return the word test." }],
    });
    const completed = await client.waitFor((message) => message.method === "turn/completed" && message.params?.turn?.id === turn.turn.id);
    return {
      interface: "codex app-server --stdio",
      case: "failure signaling",
      outcome: completed.params.turn.status === "failed" ? "passed" : "failed",
      turn_status: completed.params.turn.status,
      detail: completed.params.turn.error?.message ?? null,
    };
  } catch (error) {
    return { interface: "codex app-server --stdio", case: "failure signaling", outcome: "passed", detail: error.message };
  }
}

const version = await runProcess("codex", ["--version"]);
summary.codex_version = version.stdout.trim();

summary.probes.push(await execGeneration("daily", dailyPrompt, join(here, "daily.schema.json")));
summary.probes.push(await execGeneration("weekly", weeklyPrompt, join(here, "weekly.schema.json")));
summary.probes.push(await execCancellation());
summary.probes.push(await execFailure());

const appServer = await startAppServer();
try {
  summary.probes.push(await appServerGeneration(appServer, "daily", dailyPrompt, dailySchema));
  summary.probes.push(await appServerGeneration(appServer, "weekly", weeklyPrompt, weeklySchema));
  summary.probes.push(await appServerCancellation(appServer));
  summary.probes.push(await appServerFailure(appServer));
  await writeFile(join(resultsDir, `${stamp}-app-server.jsonl`), appServer.events.map((event) => JSON.stringify(event)).join("\n") + "\n");
} finally {
  appServer.close();
}

await writeFile(join(resultsDir, "latest.json"), JSON.stringify(summary, null, 2) + "\n");
console.table(summary.probes.map(({ interface: surface, case: probe, outcome }) => ({ surface, probe, outcome })));
console.log(`\nDetailed results: ${join(resultsDir, "latest.json")}`);
