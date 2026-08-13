import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createWorklogService } from "../src/service.js";

async function callMcp(messages) {
  const child = spawn(process.execPath, ["src/mcp.js"], { cwd: path.resolve(import.meta.dirname, "..") });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.end();
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0, stderr);
  return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function callCli(args, input) {
  const child = spawn(process.execPath, ["src/cli.js", ...args], { cwd: path.resolve(import.meta.dirname, "..") });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  if (input !== undefined) child.stdin.end(JSON.stringify(input));
  else child.stdin.end();
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

test("initializes a workspace and retries one inclusion without duplicating its snapshot", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-workspace-"));
  const service = createWorklogService();

  const initialized = await service.initializeWorkspace({ workspacePath });
  const request = {
    workspacePath,
    operationId: "include-2026-08-13-session-a-v1",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "设计纳入闭环" },
    content: [{ kind: "fact", text: "确定纳入持久化的验收边界" }],
    cursor: { from: null, to: "turn-18" }
  };

  const first = await service.includeSession(request);
  const retried = await service.includeSession(request);
  const manifest = JSON.parse(await readFile(path.join(initialized.libraryPath, "manifest.json"), "utf8"));
  const snapshots = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));

  assert.match(initialized.workspaceId, /^[0-9a-f-]{36}$/);
  assert.equal(manifest.workspace_id, initialized.workspaceId);
  assert.equal(first.snapshotId, retried.snapshotId);
  assert.equal(retried.duplicate, true);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].log_date, "2026-08-13");
  assert.equal(snapshots[0].cursor.to, "turn-18");
  assert.match(snapshots[0].content_hash, /^[0-9a-f]{64}$/);
});

test("exposes initialization and inclusion as MCP tools", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-mcp-"));
  const responses = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "worklog_initialize", arguments: { workspacePath } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "worklog_include", arguments: {
      workspacePath,
      operationId: "mcp-inclusion-1",
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { title: "MCP 契约" },
      content: [{ kind: "fact", text: "MCP 调用通过真实日志库保存" }],
      cursor: { from: null, to: "turn-3" }
    } } }
  ]);

  assert.equal(responses[0].result.serverInfo.name, "codex-worklog");
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), ["worklog_initialize", "worklog_include"]);
  assert.equal(responses[2].result.structuredContent.created, true);
  assert.equal(responses[3].result.structuredContent.duplicate, false);
});

test("local fallback uses the same initialization and inclusion contract", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-cli-"));
  const initialized = await callCli(["initialize", "--workspace", workspacePath]);
  assert.equal(initialized.exitCode, 0, initialized.stderr);
  assert.equal(JSON.parse(initialized.stdout).created, true);

  const request = {
    workspacePath,
    operationId: "cli-inclusion-1",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "本地降级入口" },
    content: [{ kind: "fact", text: "本地入口复用纳入契约" }],
    cursor: { from: null, to: "turn-4" }
  };
  const included = await callCli(["include", "--input", "-"], request);
  const retried = await callCli(["include", "--input", "-"], request);

  assert.equal(included.exitCode, 0, included.stderr);
  assert.equal(JSON.parse(included.stdout).duplicate, false);
  assert.equal(JSON.parse(retried.stdout).duplicate, true);
});

test("rejects a reused operation ID when its input changed", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-operation-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const request = {
    workspacePath,
    operationId: "stable-operation",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "操作冲突" },
    content: [{ kind: "fact", text: "第一次输入" }]
  };
  await service.includeSession(request);

  await assert.rejects(
    service.includeSession({ ...request, content: [{ kind: "fact", text: "被改变的输入" }] }),
    { code: "OPERATION_CONFLICT" }
  );
});

test("recognizes a retry when the same workspace is addressed by an equivalent path", async () => {
  const parentPath = await mkdtemp(path.join(tmpdir(), "worklog-path-"));
  const workspacePath = path.join(parentPath, "workspace");
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const request = {
    workspacePath,
    operationId: "path-stable-operation",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "稳定目标" },
    content: [{ kind: "fact", text: "相同工作区路径解析到同一目标" }]
  };
  const first = await service.includeSession(request);
  const previousDirectory = process.cwd();
  process.chdir(parentPath);
  try {
    const retried = await service.includeSession({ ...request, workspacePath: "workspace" });
    assert.equal(retried.snapshotId, first.snapshotId);
    assert.equal(retried.duplicate, true);
  } finally {
    process.chdir(previousDirectory);
  }
});

test("uses the returned local source identity for a later incremental inclusion", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-incremental-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  const first = await service.includeSession({
    workspacePath,
    operationId: "incremental-1",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "持续会话" },
    content: [{ kind: "fact", text: "第一段内容" }],
    cursor: { from: null, to: "turn-4" }
  });
  const second = await service.includeSession({
    workspacePath,
    operationId: "incremental-2",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { sourceId: first.sourceSessionId, title: "标题变化不影响身份" },
    content: [{ kind: "fact", text: "新增内容" }],
    cursor: { from: "turn-4", to: "turn-8" }
  });
  const sources = JSON.parse(await readFile(path.join(initialized.libraryPath, "sources.json"), "utf8"));
  const snapshots = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));

  assert.equal(second.sourceSessionId, first.sourceSessionId);
  assert.equal(sources.length, 1);
  assert.equal(snapshots.length, 2);
  assert.deepEqual(snapshots[1].incremental_range, { from: "turn-4", to: "turn-8" });
});

test("supports an explicit full re-inclusion mode", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-full-reinclude-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  const first = await service.includeSession({
    workspacePath,
    operationId: "full-reinclude-1",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "需要重新纳入的会话" },
    content: [{ kind: "fact", text: "首轮内容" }],
    cursor: { from: null, to: "turn-4" }
  });
  const second = await service.includeSession({
    workspacePath,
    operationId: "full-reinclude-2",
    mode: "full",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { sourceId: first.sourceSessionId, title: "需要重新纳入的会话" },
    content: [{ kind: "fact", text: "从头整理后的完整内容" }],
    cursor: { from: null, to: "turn-9" }
  });
  const snapshots = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));

  assert.equal(second.duplicate, false);
  assert.equal(snapshots[1].inclusion_mode, "full");
  assert.equal(snapshots[1].incremental_range, null);
  assert.deepEqual(snapshots[1].cursor, { from: null, to: "turn-9" });
});

test("publishes the worklog-add skill and its structured capture contract", async () => {
  const skillPath = path.resolve(import.meta.dirname, "../skills/worklog-add/SKILL.md");
  const skill = await readFile(skillPath, "utf8");

  assert.match(skill, /^---\nname: worklog-add\n/);
  assert.match(skill, /\$worklog-add/);
  assert.match(skill, /worklog_initialize/);
  assert.match(skill, /worklog_include/);
  assert.match(skill, /mode: "full"/);
  assert.match(skill, /当前会话/);
  assert.match(skill, /重复/);
  assert.match(skill, /锁/);
  assert.match(skill, /不读取任意历史会话/);
});

test("worklog-add fixtures exercise MCP success, duplicate, and actionable failure feedback", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-add-fixtures-"));
  const fixtures = JSON.parse(await readFile(path.resolve(import.meta.dirname, "fixtures/worklog-add/requests.json"), "utf8"));
  const responses = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "worklog_initialize", arguments: { workspacePath } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "worklog_include", arguments: { ...fixtures.success, workspacePath } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "worklog_include", arguments: { ...fixtures.duplicate, workspacePath } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "worklog_include", arguments: { ...fixtures.failure, workspacePath } } }
  ]);

  assert.equal(responses[1].result.isError, false);
  assert.equal(responses[1].result.structuredContent.created, true);
  assert.equal(responses[2].result.isError, false);
  assert.equal(responses[2].result.structuredContent.duplicate, false);
  assert.equal(responses[3].result.isError, false);
  assert.equal(responses[3].result.structuredContent.duplicate, true);
  assert.equal(responses[4].result.isError, true);
  assert.equal(responses[4].result.structuredContent.code, "INVALID_REQUEST");
});

test("rejects an unknown local source identity instead of creating a second source", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-unknown-source-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });

  await assert.rejects(
    service.includeSession({
      workspacePath,
      operationId: "unknown-source",
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { sourceId: "missing-source", title: "不应新建" },
      content: [{ kind: "fact", text: "不应写入" }]
    }),
    { code: "SOURCE_SESSION_NOT_FOUND" }
  );
});

test("rejects a library already owned by another workspace", async () => {
  const firstWorkspace = await mkdtemp(path.join(tmpdir(), "worklog-owner-a-"));
  const secondWorkspace = await mkdtemp(path.join(tmpdir(), "worklog-owner-b-"));
  const sharedLibrary = path.join(firstWorkspace, "shared-library");
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath: firstWorkspace, libraryPath: sharedLibrary });

  await assert.rejects(
    service.initializeWorkspace({ workspacePath: secondWorkspace, libraryPath: sharedLibrary }),
    { code: "WORKSPACE_OWNERSHIP_CONFLICT" }
  );
});

test("returns an actionable error when the write lock times out", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-lock-"));
  const service = createWorklogService({ lockTimeoutMs: 30 });
  const initialized = await service.initializeWorkspace({ workspacePath });
  const lock = await open(path.join(initialized.libraryPath, ".write.lock"), "wx");
  try {
    await assert.rejects(
      service.includeSession({
        workspacePath,
        operationId: "locked-operation",
        logDate: "2026-08-13",
        timezone: "Asia/Shanghai",
        sourceSession: { title: "锁超时" },
        content: [{ kind: "fact", text: "不应写入" }]
      }),
      (error) => error.code === "LOCK_TIMEOUT" && error.details.libraryPath === initialized.libraryPath
    );
  } finally {
    await lock.close();
  }
});
