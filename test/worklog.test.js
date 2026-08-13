import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, open, readFile, stat, writeFile } from "node:fs/promises";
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
  assert.deepEqual(responses[1].result.tools.map((tool) => tool.name), [
    "worklog_open_report_panel",
    "worklog_initialize",
    "worklog_include",
    "worklog_daily_prepare",
    "worklog_daily_save_batch",
    "worklog_daily_finalize",
    "worklog_daily_list_versions",
    "worklog_daily_edit",
    "worklog_daily_confirm",
    "worklog_daily_handle_external",
    "worklog_weekly_prepare",
    "worklog_weekly_finalize",
    "worklog_weekly_list_versions",
    "worklog_weekly_edit",
    "worklog_weekly_submit",
    "worklog_weekly_handle_external",
    "worklog_snapshots_clean",
    "worklog_library_diagnose",
    "worklog_library_export"
  ]);
  assert.equal(responses[2].result.structuredContent.created, true);
  assert.equal(responses[3].result.structuredContent.duplicate, false);
});

test("publishes the optional report panel as an MCP Apps resource", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-panel-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const draft = await createDailyDraft(service, workspacePath, 901, "面板读取真实日报。 ");

  const responses = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
    { jsonrpc: "2.0", id: 2, method: "resources/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "ui://worklog/report-panel.html" } },
    { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "worklog_open_report_panel", arguments: { workspacePath, logDate: "2026-08-13" } } }
  ]);

  assert.equal(responses[0].result.capabilities.resources.listChanged, false);
  assert.equal(responses[1].result.resources[0].uri, "ui://worklog/report-panel.html");
  const resource = responses[2].result.contents[0];
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.match(resource.text, /ui\/notifications\/tool-result/);
  assert.match(resource.text, /worklog_daily_edit/);
  assert.match(resource.text, /worklog_weekly_handle_external/);
  assert.equal(resource._meta.ui.prefersBorder, false);
  const panelTool = responses[3].result.tools.find((tool) => tool.name === "worklog_open_report_panel");
  assert.equal(panelTool._meta.ui.resourceUri, "ui://worklog/report-panel.html");
  assert.equal(panelTool.annotations.readOnlyHint, true);
  const panel = responses[4].result.structuredContent;
  assert.equal(panel.daily.versions[0].dailyDraftId, draft.dailyDraftId);
  assert.equal(panel.daily.versions[0].content, "# 2026-08-13 日报\n\n## 今日完成\n\n- 面板读取真实日报。 \n");
  assert.deepEqual(panel.archive, ["2026-08-13"]);
  assert.equal(panel.pendingWeeklyCount, 0);
});

test("publishes success, failure, and explicit exclusion in the daily batch MCP contract", async () => {
  const responses = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
  ]);
  const batchTool = responses[0].result.tools.find((tool) => tool.name === "worklog_daily_save_batch");
  const schema = batchTool.inputSchema;

  assert.deepEqual(schema.oneOf, [
    { required: ["workItems"] },
    { required: ["failure"] },
    { required: ["exclude"] }
  ]);
  assert.equal(schema.properties.workItems.items.additionalProperties, false);
  assert.deepEqual(schema.properties.conflicts.items.required, ["description", "resolved"]);
  assert.deepEqual(schema.properties.failure.required, ["code", "message"]);
  assert.deepEqual(schema.properties.exclude.required, ["userConfirmed", "reason"]);
  const finalizeTool = responses[0].result.tools.find((tool) => tool.name === "worklog_daily_finalize");
  assert.deepEqual(finalizeTool.inputSchema.properties.draft.required, ["sections"]);
  assert.deepEqual(
    finalizeTool.inputSchema.properties.draft.properties.sections.items.properties.entries.items.required,
    ["text", "evidenceStatementIds"]
  );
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

test("local fallback uses the same daily generation contract", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-cli-"));
  await callCli(["initialize", "--workspace", workspacePath]);
  const included = await callCli(["include", "--input", "-"], {
    workspacePath,
    operationId: "daily-cli-source",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "日报本地入口" },
    content: [{ kind: "fact", text: "本地入口复用日报生成契约" }]
  });
  assert.equal(included.exitCode, 0, included.stderr);

  const preparedCall = await callCli(["daily-prepare", "--input", "-"], {
    workspacePath,
    operationId: "daily-cli-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1"
  });
  assert.equal(preparedCall.exitCode, 0, preparedCall.stderr);
  const prepared = JSON.parse(preparedCall.stdout);
  const savedCall = await callCli(["daily-save-batch", "--input", "-"], {
    workspacePath,
    operationId: "daily-cli-save",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: "daily-cli",
      content: [{ kind: "fact", text: "本地入口复用日报生成契约", snapshotIds: [prepared.batch.snapshots[0].snapshotId] }]
    }]
  });
  assert.equal(savedCall.exitCode, 0, savedCall.stderr);
  const saved = JSON.parse(savedCall.stdout);
  const finalizedCall = await callCli(["daily-finalize", "--input", "-"], {
    workspacePath,
    operationId: "daily-cli-finalize",
    generationId: prepared.generationId,
    draft: {
      sections: [{
        heading: "今日完成",
        entries: [{
          text: "本地入口复用日报生成契约。",
          evidenceStatementIds: [saved.workItems[0].sections.content[0].statementId]
        }]
      }]
    }
  });
  assert.equal(finalizedCall.exitCode, 0, finalizedCall.stderr);
  const finalized = JSON.parse(finalizedCall.stdout);
  assert.equal(finalized.version, 1);
  assert.match(await readFile(finalized.markdownPath, "utf8"), /本地入口复用日报生成契约/);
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

test("generates structured daily detail and the first immutable Markdown draft", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-"));
  const setup = await callMcp([
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "worklog_initialize", arguments: { workspacePath } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "worklog_include", arguments: {
      workspacePath,
      operationId: "daily-source-1",
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { title: "实现日报生成" },
      content: [{ kind: "fact", text: "完成日报生成的首个纵向闭环" }]
    } } }
  ]);
  assert.equal(setup[1].result.isError, false);

  const prepared = await callMcp([
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "worklog_daily_prepare", arguments: {
      workspacePath,
      operationId: "prepare-daily-1",
      logDate: "2026-08-13",
      strategyVersion: "daily-v1",
      modelId: "codex-current",
      maxSnapshotsPerBatch: 1
    } } }
  ]);
  const preparation = prepared[0].result.structuredContent;
  assert.equal(preparation.batch.snapshots.length, 1);
  assert.equal(preparation.remainingBatchCount, 0);

  const snapshotId = preparation.batch.snapshots[0].snapshotId;
  const saved = await callMcp([
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "worklog_daily_save_batch", arguments: {
      workspacePath,
      operationId: "save-daily-batch-1",
      generationId: preparation.generationId,
      batchId: preparation.batch.batchId,
      workItems: [{
        mergeKey: "daily-generation",
        content: [{ kind: "fact", text: "完成日报生成的首个纵向闭环", snapshotIds: [snapshotId] }],
        results: [{ kind: "fact", text: "真实日志库已可保存日报版本", snapshotIds: [snapshotId] }]
      }]
    } } }
  ]);
  const batchResult = saved[0].result.structuredContent;
  assert.equal(batchResult.status, "ready");
  assert.equal(batchResult.workItems.length, 1);

  const statementIds = Object.values(batchResult.workItems[0].sections).flat().map((statement) => statement.statementId);
  const finalized = await callMcp([
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "worklog_daily_finalize", arguments: {
      workspacePath,
      operationId: "finalize-daily-1",
      generationId: preparation.generationId,
      draft: {
        sections: [{
          heading: "今日完成",
          entries: [{ text: "完成日报生成闭环，结果已保存到真实日志库。", evidenceStatementIds: statementIds }]
        }]
      }
    } } }
  ]);
  const draft = finalized[0].result.structuredContent;
  const initialized = setup[0].result.structuredContent;
  const markdown = await readFile(draft.markdownPath, "utf8");
  const records = JSON.parse(await readFile(path.join(initialized.libraryPath, "daily-generations.json"), "utf8"));

  assert.equal(draft.version, 1);
  assert.equal(draft.status, "draft");
  assert.equal(markdown, "# 2026-08-13 日报\n\n## 今日完成\n\n- 完成日报生成闭环，结果已保存到真实日志库。\n");
  assert.equal(records[0].status, "completed");
  assert.equal(records[0].strategy_version, "daily-v1");
  assert.equal(records[0].model_id, "codex-current");
  assert.match(records[0].input_hash, /^[0-9a-f]{64}$/);
  assert.equal(records[0].output_version, 1);
});

test("splits and merges work items while enforcing fact and inference evidence", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-merge-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const first = await service.includeSession({
    workspacePath,
    operationId: "merge-source-1",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "多主题会话" },
    content: [{ kind: "fact", text: "实现日报生成，同时排查纳入问题" }]
  });
  const second = await service.includeSession({
    workspacePath,
    operationId: "merge-source-2",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "日报补充讨论" },
    content: [{ kind: "fact", text: "补充日报生成的验证结果" }]
  });
  const invalidFactPrepared = await service.prepareDaily({
    workspacePath,
    operationId: "invalid-fact-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 2
  });

  await assert.rejects(
    service.saveDailyBatch({
      workspacePath,
      operationId: "invalid-fact",
      generationId: invalidFactPrepared.generationId,
      batchId: invalidFactPrepared.batch.batchId,
      workItems: [{ mergeKey: "invalid", content: [{ kind: "fact", text: "缺少来源" }] }]
    }),
    { code: "INVALID_GENERATION_OUTPUT" }
  );
  const invalidMergeKeyPrepared = await service.prepareDaily({
    workspacePath,
    operationId: "invalid-merge-key-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 2
  });
  await assert.rejects(
    service.saveDailyBatch({
      workspacePath,
      operationId: "invalid-merge-key",
      generationId: invalidMergeKeyPrepared.generationId,
      batchId: invalidMergeKeyPrepared.batch.batchId,
      workItems: [{
        mergeKey: "",
        content: [{ kind: "fact", text: "无法归并的事项", snapshotIds: [first.snapshotId] }]
      }]
    }),
    (error) => error.code === "INVALID_GENERATION_OUTPUT"
      && error.details.repairAttempt === 1
      && error.details.retryAllowed === true
  );
  const unexpectedSectionPrepared = await service.prepareDaily({
    workspacePath,
    operationId: "unexpected-section-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 2
  });
  await assert.rejects(
    service.saveDailyBatch({
      workspacePath,
      operationId: "unexpected-section",
      generationId: unexpectedSectionPrepared.generationId,
      batchId: unexpectedSectionPrepared.batch.batchId,
      workItems: [{
        mergeKey: "unexpected",
        content: [{ kind: "fact", text: "合法工作内容", snapshotIds: [first.snapshotId] }],
        summary: [{ kind: "fact", text: "不受支持的栏目", snapshotIds: [first.snapshotId] }]
      }]
    }),
    { code: "INVALID_GENERATION_OUTPUT" }
  );
  const invalidInferencePrepared = await service.prepareDaily({
    workspacePath,
    operationId: "invalid-inference-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 2
  });
  await assert.rejects(
    service.saveDailyBatch({
      workspacePath,
      operationId: "invalid-inference",
      generationId: invalidInferencePrepared.generationId,
      batchId: invalidInferencePrepared.batch.batchId,
      workItems: [{ mergeKey: "invalid", content: [{ kind: "inference", text: "缺少依据与置信度" }] }]
    }),
    { code: "INVALID_GENERATION_OUTPUT" }
  );
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "merge-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 2
  });

  const saved = await service.saveDailyBatch({
    workspacePath,
    operationId: "merge-save",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [
      {
        mergeKey: "daily-generation",
        content: [{ kind: "fact", text: "实现日报生成闭环", snapshotIds: [first.snapshotId] }],
        results: [{
          kind: "inference",
          text: "日报生成接口已接近稳定",
          basis: "正常生成闭环已经通过真实日志库测试",
          confidence: "medium",
          userConfirmed: false
        }]
      },
      {
        mergeKey: "inclusion-fix",
        content: [{ kind: "fact", text: "排查纳入问题", snapshotIds: [first.snapshotId] }]
      },
      {
        mergeKey: "daily-generation",
        results: [{ kind: "fact", text: "补充验证结果已通过", snapshotIds: [second.snapshotId] }],
        risks: []
      }
    ]
  });

  assert.equal(saved.workItems.length, 2);
  const dailyItem = saved.workItems.find((item) => item.mergeKey === "daily-generation");
  assert.equal(dailyItem.sections.content.length, 1);
  assert.equal(dailyItem.sections.results.length, 2);
  assert.equal("risks" in dailyItem.sections, false);
  assert.equal(dailyItem.sections.results[0].kind, "inference");
  assert.equal(dailyItem.sections.results[0].confidence, "medium");
  assert.equal(dailyItem.sections.results[0].userConfirmed, false);
});

test("retries only a failed snapshot batch and requires explicit exclusion before finalizing", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-retry-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  for (const [index, text] of ["第一批事实", "第二批事实"].entries()) {
    await service.includeSession({
      workspacePath,
      operationId: `retry-source-${index}`,
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { title: `来源 ${index + 1}` },
      content: [{ kind: "fact", text }]
    });
  }
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "retry-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 1
  });
  const firstSaved = await service.saveDailyBatch({
    workspacePath,
    operationId: "retry-save-first",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: "first",
      content: [{ kind: "fact", text: "处理第一批事实", snapshotIds: [prepared.batch.snapshots[0].snapshotId] }]
    }]
  });
  assert.equal(firstSaved.nextBatch.snapshots.length, 1);

  const failed = await service.saveDailyBatch({
    workspacePath,
    operationId: "retry-fail-second",
    generationId: prepared.generationId,
    batchId: firstSaved.nextBatch.batchId,
    failure: { code: "MODEL_OUTPUT_INTERRUPTED", message: "结构化响应中断" }
  });
  assert.equal(failed.status, "incomplete");
  assert.equal(failed.retryBatch.batchId, firstSaved.nextBatch.batchId);
  assert.equal(failed.retryBatch.retryCount, 1);

  await assert.rejects(
    service.finalizeDaily({
      workspacePath,
      operationId: "retry-finalize-too-soon",
      generationId: prepared.generationId,
      draft: { sections: [{ heading: "今日完成", entries: [{ text: "只处理了第一批", evidenceStatementIds: [firstSaved.workItems[0].sections.content[0].statementId] }] }] }
    }),
    { code: "GENERATION_INCOMPLETE" }
  );

  const excluded = await service.saveDailyBatch({
    workspacePath,
    operationId: "retry-exclude-second",
    generationId: prepared.generationId,
    batchId: firstSaved.nextBatch.batchId,
    exclude: { userConfirmed: true, reason: "用户确认该来源无法恢复且不纳入本次日报" }
  });
  assert.equal(excluded.status, "ready");
  assert.equal(excluded.excludedInputs.length, 1);

  const draft = await service.finalizeDaily({
    workspacePath,
    operationId: "retry-finalize-after-exclusion",
    generationId: prepared.generationId,
    draft: { sections: [{ heading: "今日完成", entries: [{ text: "处理第一批事实", evidenceStatementIds: [firstSaved.workItems[0].sections.content[0].statementId] }] }] }
  });
  assert.equal(draft.version, 1);
});

test("retries a failed batch without reprocessing completed batches", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-recover-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  for (const [index, text] of ["已完成的第一批", "一度失败的第二批"].entries()) {
    await service.includeSession({
      workspacePath,
      operationId: `recover-source-${index}`,
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { title: `恢复来源 ${index + 1}` },
      content: [{ kind: "fact", text }]
    });
  }
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "recover-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 1
  });
  const first = await service.saveDailyBatch({
    workspacePath,
    operationId: "recover-first",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: "first-completed",
      content: [{ kind: "fact", text: "已完成的第一批", snapshotIds: [prepared.batch.snapshots[0].snapshotId] }]
    }]
  });
  const failedBatchId = first.nextBatch.batchId;
  const failedSnapshotId = first.nextBatch.snapshots[0].snapshotId;
  await service.saveDailyBatch({
    workspacePath,
    operationId: "recover-failure",
    generationId: prepared.generationId,
    batchId: failedBatchId,
    failure: { code: "MODEL_OUTPUT_INTERRUPTED", message: "第二批响应中断" }
  });

  const recovered = await service.saveDailyBatch({
    workspacePath,
    operationId: "recover-second",
    generationId: prepared.generationId,
    batchId: failedBatchId,
    workItems: [{
      mergeKey: "second-recovered",
      content: [{ kind: "fact", text: "第二批重试成功", snapshotIds: [failedSnapshotId] }]
    }]
  });

  assert.equal(recovered.status, "ready");
  assert.equal(recovered.workItems.length, 2);
  assert.equal(recovered.workItems.filter((item) => item.mergeKey === "first-completed").length, 1);
  const statementIds = recovered.workItems.flatMap((item) => item.sections.content.map((statement) => statement.statementId));
  const draft = await service.finalizeDaily({
    workspacePath,
    operationId: "recover-finalize",
    generationId: prepared.generationId,
    draft: {
      sections: [{
        heading: "今日完成",
        entries: [{ text: "两个批次均已处理完成。", evidenceStatementIds: statementIds }]
      }]
    }
  });
  assert.equal(draft.version, 1);
});

test("stops schema repair after two failures and blocks conflicts or unconfirmed inference", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-gates-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const included = await service.includeSession({
    workspacePath,
    operationId: "gate-source",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "门禁来源" },
    content: [{ kind: "fact", text: "存在需要确认的判断" }]
  });
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "gate-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1"
  });
  for (const [attempt, operationId] of [[1, "gate-invalid-1"], [2, "gate-invalid-2"]]) {
    await assert.rejects(
      service.saveDailyBatch({
        workspacePath,
        operationId,
        generationId: prepared.generationId,
        batchId: prepared.batch.batchId,
        workItems: [{ mergeKey: "gate", content: [{ kind: "inference", text: "缺少依据" }] }]
      }),
      (error) => error.code === "INVALID_GENERATION_OUTPUT"
        && error.details.repairAttempt === attempt
      && error.details.retryAllowed === (attempt < 2)
    );
  }

  await assert.rejects(
    service.saveDailyBatch({
      workspacePath,
      operationId: "gate-third-attempt",
      generationId: prepared.generationId,
      batchId: prepared.batch.batchId,
      workItems: [{
        mergeKey: "gate",
        content: [{ kind: "fact", text: "第三次自动尝试不应落库", snapshotIds: [included.snapshotId] }]
      }]
    }),
    { code: "GENERATION_REPAIR_LIMIT" }
  );

  const conflictPrepared = await service.prepareDaily({
    workspacePath,
    operationId: "gate-conflict-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1"
  });

  const saved = await service.saveDailyBatch({
    workspacePath,
    operationId: "gate-valid",
    generationId: conflictPrepared.generationId,
    batchId: conflictPrepared.batch.batchId,
    workItems: [{
      mergeKey: "gate",
      content: [{ kind: "fact", text: "记录门禁事实", snapshotIds: [included.snapshotId] }],
      results: [{ kind: "inference", text: "接口可投入使用", basis: "当前只有局部验证", confidence: "low" }]
    }],
    conflicts: [{ description: "对接口是否可投入使用存在相反判断", resolved: false }]
  });
  const inferenceId = saved.workItems[0].sections.results[0].statementId;
  await assert.rejects(
    service.finalizeDaily({
      workspacePath,
      operationId: "gate-conflict-finalize",
      generationId: conflictPrepared.generationId,
      draft: { sections: [{ heading: "今日完成", entries: [{ text: "接口可投入使用", evidenceStatementIds: [inferenceId] }] }] }
    }),
    (error) => error.code === "GENERATION_BLOCKED"
      && error.details.unresolvedConflictCount === 1
      && error.details.unconfirmedInferenceCount === 1
  );
});

test("records at most two daily draft schema repair attempts", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-draft-repair-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  const included = await service.includeSession({
    workspacePath,
    operationId: "draft-repair-source",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "成稿修复" },
    content: [{ kind: "fact", text: "验证成稿结构修复上限" }]
  });
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "draft-repair-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1"
  });
  const saved = await service.saveDailyBatch({
    workspacePath,
    operationId: "draft-repair-save",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: "draft-repair",
      content: [{ kind: "fact", text: "验证成稿结构修复上限", snapshotIds: [included.snapshotId] }]
    }]
  });
  const statementId = saved.workItems[0].sections.content[0].statementId;

  for (const [attempt, operationId] of [[1, "draft-repair-invalid-1"], [2, "draft-repair-invalid-2"]]) {
    await assert.rejects(
      service.finalizeDaily({
        workspacePath,
        operationId,
        generationId: prepared.generationId,
        draft: { sections: [{ heading: "", entries: [{ text: "无效成稿", evidenceStatementIds: [statementId] }] }] }
      }),
      (error) => error.code === "INVALID_GENERATION_OUTPUT"
        && error.details.repairAttempt === attempt
        && error.details.retryAllowed === (attempt < 2)
    );
  }
  await assert.rejects(
    service.finalizeDaily({
      workspacePath,
      operationId: "draft-repair-third",
      generationId: prepared.generationId,
      draft: { sections: [{ heading: "今日完成", entries: [{ text: "第三次自动尝试", evidenceStatementIds: [statementId] }] }] }
    }),
    { code: "GENERATION_REPAIR_LIMIT" }
  );
  const generations = JSON.parse(await readFile(path.join(initialized.libraryPath, "daily-generations.json"), "utf8"));
  const generation = generations.find((item) => item.generation_id === prepared.generationId);
  assert.equal(generation.validation_results.filter((result) => result.stage === "finalize" && !result.valid).length, 2);
});

test("preserves correction relationships while merging snapshot batches", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-correction-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  for (const [index, text] of ["首次记录的结论", "用户修正后的结论"].entries()) {
    await service.includeSession({
      workspacePath,
      operationId: `correction-source-${index}`,
      logDate: "2026-08-13",
      timezone: "Asia/Shanghai",
      sourceSession: { title: `修正来源 ${index + 1}` },
      content: [{ kind: "fact", text }]
    });
  }
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: "correction-prepare",
    logDate: "2026-08-13",
    strategyVersion: "daily-v1",
    maxSnapshotsPerBatch: 1
  });
  const original = await service.saveDailyBatch({
    workspacePath,
    operationId: "correction-original",
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: "original-conclusion",
      content: [{ kind: "fact", text: "首次记录的结论", snapshotIds: [prepared.batch.snapshots[0].snapshotId] }]
    }]
  });
  const corrected = await service.saveDailyBatch({
    workspacePath,
    operationId: "correction-replacement",
    generationId: prepared.generationId,
    batchId: original.nextBatch.batchId,
    workItems: [{
      mergeKey: "corrected-conclusion",
      correctsWorkItemId: original.workItems[0].workItemId,
      content: [{ kind: "fact", text: "用户修正后的结论", snapshotIds: [original.nextBatch.snapshots[0].snapshotId] }],
      risks: [{ kind: "fact", text: "旧结论可能仍在外部流转", snapshotIds: [original.nextBatch.snapshots[0].snapshotId] }],
      nextSteps: [{ kind: "fact", text: "同步更正后的结论", snapshotIds: [original.nextBatch.snapshots[0].snapshotId] }]
    }]
  });

  const correction = corrected.workItems.find((item) => item.mergeKey === "corrected-conclusion");
  assert.equal(correction.correctsWorkItemId, original.workItems[0].workItemId);
  assert.equal(correction.sections.risks[0].text, "旧结论可能仍在外部流转");
  assert.equal(correction.sections.nextSteps[0].text, "同步更正后的结论");
});

test("regenerates to a new immutable version and rejects changed input under one operation ID", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-versions-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  const included = await service.includeSession({
    workspacePath,
    operationId: "versions-source",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "版本化日报" },
    content: [{ kind: "fact", text: "验证日报版本不可变" }]
  });

  async function generate(sequence, text) {
    const preparationRequest = {
      workspacePath,
      operationId: `versions-prepare-${sequence}`,
      logDate: "2026-08-13",
      strategyVersion: "daily-v1"
    };
    const prepared = await service.prepareDaily(preparationRequest);
    const saved = await service.saveDailyBatch({
      workspacePath,
      operationId: `versions-save-${sequence}`,
      generationId: prepared.generationId,
      batchId: prepared.batch.batchId,
      workItems: [{
        mergeKey: "versions",
        content: [{ kind: "fact", text: "验证日报版本不可变", snapshotIds: [included.snapshotId] }]
      }]
    });
    const statementId = saved.workItems[0].sections.content[0].statementId;
    const finalizeRequest = {
      workspacePath,
      operationId: `versions-finalize-${sequence}`,
      generationId: prepared.generationId,
      draft: { sections: [{ heading: "今日完成", entries: [{ text, evidenceStatementIds: [statementId] }] }] }
    };
    const finalized = await service.finalizeDaily(finalizeRequest);
    return { preparationRequest, prepared, finalizeRequest, finalized };
  }

  const first = await generate(1, "生成第一版日报。 ");
  const firstContent = await readFile(first.finalized.markdownPath, "utf8");
  const retried = await service.finalizeDaily(first.finalizeRequest);
  assert.equal(retried.dailyDraftId, first.finalized.dailyDraftId);
  assert.equal(retried.duplicate, true);

  await assert.rejects(
    service.prepareDaily({ ...first.preparationRequest, strategyVersion: "changed-strategy" }),
    { code: "OPERATION_CONFLICT" }
  );
  await assert.rejects(
    service.finalizeDaily({
      ...first.finalizeRequest,
      draft: { sections: [{ heading: "今日完成", entries: [{ text: "改变后的输入", evidenceStatementIds: first.finalizeRequest.draft.sections[0].entries[0].evidenceStatementIds }] }] }
    }),
    { code: "OPERATION_CONFLICT" }
  );

  const second = await generate(2, "生成第二版日报。");
  assert.equal(second.finalized.version, 2);
  assert.equal(await readFile(first.finalized.markdownPath, "utf8"), firstContent);
  assert.notEqual(second.finalized.markdownPath, first.finalized.markdownPath);
  const drafts = JSON.parse(await readFile(path.join(initialized.libraryPath, "daily-drafts.json"), "utf8"));
  assert.deepEqual(drafts.map((draft) => draft.version), [1, 2]);
});

test("publishes the worklog-daily skill as the three-stage generation workflow", async () => {
  const skillPath = path.resolve(import.meta.dirname, "../skills/worklog-daily/SKILL.md");
  const skill = await readFile(skillPath, "utf8");

  assert.match(skill, /^---\nname: worklog-daily\n/);
  assert.match(skill, /\$worklog-daily/);
  assert.match(skill, /worklog_daily_prepare/);
  assert.match(skill, /worklog_daily_save_batch/);
  assert.match(skill, /worklog_daily_finalize/);
  assert.match(skill, /最多两次/);
  assert.match(skill, /用户明确确认排除/);
  assert.match(skill, /未解决冲突/);
  assert.match(skill, /fact/);
  assert.match(skill, /inference/);
});

async function createDailyDraft(service, workspacePath, sequence, text) {
  const included = await service.includeSession({
    workspacePath,
    operationId: `review-source-${sequence}`,
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: `日报审核 ${sequence}` },
    content: [{ kind: "fact", text }]
  });
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: `review-prepare-${sequence}`,
    logDate: "2026-08-13",
    strategyVersion: "daily-v1"
  });
  const saved = await service.saveDailyBatch({
    workspacePath,
    operationId: `review-save-${sequence}`,
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: `review-${sequence}`,
      content: [{ kind: "fact", text, snapshotIds: [included.snapshotId] }]
    }]
  });
  return service.finalizeDaily({
    workspacePath,
    operationId: `review-finalize-${sequence}`,
    generationId: prepared.generationId,
    draft: {
      sections: [{
        heading: "今日完成",
        entries: [{ text, evidenceStatementIds: [saved.workItems[0].sections.content[0].statementId] }]
      }]
    }
  });
}

test("edits daily reports as new drafts and keeps one current confirmed version", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-review-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const first = await createDailyDraft(service, workspacePath, 1, "完成第一版日报审核。 ");
  const firstContent = await readFile(first.markdownPath, "utf8");
  const firstConfirmed = await service.confirmDaily({
    workspacePath,
    operationId: "review-confirm-1",
    dailyDraftId: first.dailyDraftId
  });
  const duplicateConfirmation = await service.confirmDaily({
    workspacePath,
    operationId: "review-confirm-1",
    dailyDraftId: first.dailyDraftId
  });
  assert.equal(firstConfirmed.status, "confirmed");
  assert.equal(duplicateConfirmation.duplicate, true);

  const edited = await service.editDaily({
    workspacePath,
    operationId: "review-edit-2",
    dailyDraftId: first.dailyDraftId,
    markdown: "# 2026-08-13 日报\n\n## 今日完成\n\n- 人工编辑后的第二版。\n"
  });
  assert.equal(edited.version, 2);
  assert.equal(edited.status, "draft");
  assert.equal(await readFile(first.markdownPath, "utf8"), firstContent);

  await service.confirmDaily({
    workspacePath,
    operationId: "review-confirm-2",
    dailyDraftId: edited.dailyDraftId
  });
  const history = await service.listDailyVersions({ workspacePath, logDate: "2026-08-13" });
  assert.equal(history.currentConfirmedDailyDraftId, edited.dailyDraftId);
  assert.deepEqual(history.versions.map((version) => [version.version, version.status]), [
    [2, "confirmed"],
    [1, "superseded"]
  ]);
  assert.equal(history.versions[0].content.includes("人工编辑后的第二版"), true);
  assert.equal(history.versions.every((version) => version.externallyModified === false), true);
  await assert.rejects(
    service.confirmDaily({
      workspacePath,
      operationId: "review-confirm-superseded",
      dailyDraftId: first.dailyDraftId
    }),
    { code: "INVALID_DAILY_STATUS" }
  );
});

test("stops on external Markdown changes and supports import or save-copy recovery", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-daily-external-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const original = await createDailyDraft(service, workspacePath, 3, "生成待外部编辑的日报。 ");
  const externalContent = "# 2026-08-13 日报\n\n## 今日完成\n\n- 在外部编辑器中修改。\n";
  await writeFile(original.markdownPath, externalContent, "utf8");

  const detected = await service.listDailyVersions({ workspacePath, logDate: "2026-08-13" });
  assert.equal(detected.versions[0].externallyModified, true);
  await assert.rejects(
    service.confirmDaily({
      workspacePath,
      operationId: "external-confirm-blocked",
      dailyDraftId: original.dailyDraftId
    }),
    (error) => error.code === "EXTERNAL_MODIFICATION" && error.details.actualChecksum !== error.details.expectedChecksum
  );
  await assert.rejects(
    service.editDaily({
      workspacePath,
      operationId: "external-edit-blocked",
      dailyDraftId: original.dailyDraftId,
      markdown: "不能静默覆盖"
    }),
    { code: "EXTERNAL_MODIFICATION" }
  );

  const copy = await service.handleExternalDaily({
    workspacePath,
    operationId: "external-save-copy",
    dailyDraftId: original.dailyDraftId,
    action: "save_copy"
  });
  assert.equal(await readFile(copy.copyPath, "utf8"), externalContent);
  const imported = await service.handleExternalDaily({
    workspacePath,
    operationId: "external-import",
    dailyDraftId: original.dailyDraftId,
    action: "import"
  });
  assert.equal(imported.version, 2);
  assert.equal(imported.status, "draft");
  assert.equal(await readFile(imported.markdownPath, "utf8"), externalContent);
  const importedDuplicate = await service.handleExternalDaily({
    workspacePath,
    operationId: "external-import",
    dailyDraftId: original.dailyDraftId,
    action: "import"
  });
  assert.equal(importedDuplicate.dailyDraftId, imported.dailyDraftId);
  assert.equal(importedDuplicate.duplicate, true);
});

test("exposes daily review operations through MCP and the local fallback", async () => {
  const responses = await callMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]);
  const byName = Object.fromEntries(responses[0].result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.worklog_daily_list_versions.inputSchema.required, ["workspacePath", "logDate"]);
  assert.deepEqual(byName.worklog_daily_edit.inputSchema.required, ["workspacePath", "operationId", "dailyDraftId", "markdown"]);
  assert.deepEqual(byName.worklog_daily_confirm.inputSchema.required, ["workspacePath", "operationId", "dailyDraftId"]);
  assert.deepEqual(byName.worklog_daily_handle_external.inputSchema.properties.action.enum, ["import", "save_copy"]);

  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-review-cli-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const draft = await createDailyDraft(service, workspacePath, 4, "通过本地入口审核日报。 ");
  const confirmedCall = await callCli(["daily-confirm", "--input", "-"], {
    workspacePath,
    operationId: "review-cli-confirm",
    dailyDraftId: draft.dailyDraftId
  });
  assert.equal(confirmedCall.exitCode, 0, confirmedCall.stderr);
  assert.equal(JSON.parse(confirmedCall.stdout).status, "confirmed");
  const historyCall = await callCli(["daily-list-versions", "--input", "-"], { workspacePath, logDate: "2026-08-13" });
  assert.equal(historyCall.exitCode, 0, historyCall.stderr);
  assert.equal(JSON.parse(historyCall.stdout).currentConfirmedDailyDraftId, draft.dailyDraftId);
});

async function createConfirmedDaily(service, workspacePath, sequence, logDate, text) {
  const included = await service.includeSession({
    workspacePath,
    operationId: `weekly-include-${sequence}`,
    logDate,
    timezone: "Asia/Shanghai",
    sourceSession: { title: `周报来源 ${sequence}` },
    content: [{ kind: "fact", text }]
  });
  const prepared = await service.prepareDaily({
    workspacePath,
    operationId: `weekly-daily-prepare-${sequence}`,
    logDate,
    strategyVersion: "daily-v1"
  });
  const saved = await service.saveDailyBatch({
    workspacePath,
    operationId: `weekly-daily-save-${sequence}`,
    generationId: prepared.generationId,
    batchId: prepared.batch.batchId,
    workItems: [{
      mergeKey: `weekly-${sequence}`,
      content: [{ kind: "fact", text, snapshotIds: [included.snapshotId] }]
    }]
  });
  const draft = await service.finalizeDaily({
    workspacePath,
    operationId: `weekly-daily-finalize-${sequence}`,
    generationId: prepared.generationId,
    draft: { sections: [{ heading: "今日完成", entries: [{ text, evidenceStatementIds: [saved.workItems[0].sections.content[0].statementId] }] }] }
  });
  await service.confirmDaily({
    workspacePath,
    operationId: `weekly-daily-confirm-${sequence}`,
    dailyDraftId: draft.dailyDraftId
  });
  return draft;
}

function weeklyDraft(dailyDraftIds) {
  return {
    sections: [
      { heading: "本周完成", entries: [{ text: "完成周报闭环。", evidenceDailyDraftIds: dailyDraftIds }] },
      { heading: "关键进展", entries: [{ text: "日报均已确认。", evidenceDailyDraftIds: dailyDraftIds }] },
      { heading: "问题与风险", entries: [] },
      { heading: "下周计划", entries: [{ text: "继续验证报告流程。", evidenceDailyDraftIds: dailyDraftIds }] },
      { heading: "个人思考与方法沉淀", entries: [{ text: "先确认日报再汇总可保持事实边界。", evidenceDailyDraftIds: dailyDraftIds }] }
    ]
  };
}

test("prepares Monday-to-Sunday weekly input from only current confirmed daily reports", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-weekly-range-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const monday = await createConfirmedDaily(service, workspacePath, 101, "2026-12-28", "完成跨年周的周一工作。");
  const sunday = await createConfirmedDaily(service, workspacePath, 102, "2027-01-03", "完成跨年周的周日工作。");

  await assert.rejects(
    service.prepareWeekly({
      workspacePath,
      operationId: "weekly-range-missing",
      weekContainingDate: "2027-01-03",
      timezone: "Asia/Shanghai",
      strategyVersion: "weekly-v1"
    }),
    (error) => error.code === "MISSING_CONFIRMED_DAILIES"
      && error.details.weekStart === "2026-12-28"
      && error.details.weekEnd === "2027-01-03"
      && error.details.missingLogDates.length === 5
  );

  const prepared = await service.prepareWeekly({
    workspacePath,
    operationId: "weekly-range-skip",
    weekContainingDate: "2027-01-03",
    timezone: "Asia/Shanghai",
    strategyVersion: "weekly-v1",
    skippedLogDates: ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]
  });
  assert.equal(prepared.weekStart, "2026-12-28");
  assert.equal(prepared.weekEnd, "2027-01-03");
  assert.deepEqual(prepared.inputs.map((input) => input.dailyDraftId), [monday.dailyDraftId, sunday.dailyDraftId]);
  assert.equal(prepared.inputs.every((input) => input.content.includes("日报")), true);
});

test("generates, explicitly submits, and revises immutable weekly reports", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-weekly-lifecycle-"));
  const service = createWorklogService({ now: (() => {
    let minute = 0;
    return () => new Date(`2026-08-13T10:${String(minute++).padStart(2, "0")}:00.000Z`);
  })() });
  await service.initializeWorkspace({ workspacePath });
  const daily = await createConfirmedDaily(service, workspacePath, 201, "2026-08-13", "完成周报版本状态机。");
  const prepared = await service.prepareWeekly({
    workspacePath,
    operationId: "weekly-lifecycle-prepare",
    weekContainingDate: "2026-08-16",
    timezone: "Asia/Shanghai",
    strategyVersion: "weekly-v1",
    skippedLogDates: ["2026-08-10", "2026-08-11", "2026-08-12", "2026-08-14", "2026-08-15", "2026-08-16"]
  });
  await assert.rejects(
    service.finalizeWeekly({
      workspacePath,
      operationId: "weekly-conflict-blocked",
      generationId: prepared.generationId,
      draft: weeklyDraft([daily.dailyDraftId]),
      conflicts: [{ description: "两份日报对进度判断不同", userConfirmed: false }]
    }),
    { code: "GENERATION_BLOCKED" }
  );
  const draft = await service.finalizeWeekly({
    workspacePath,
    operationId: "weekly-lifecycle-finalize",
    generationId: prepared.generationId,
    draft: weeklyDraft([daily.dailyDraftId]),
    conflicts: []
  });
  assert.equal(draft.status, "draft");
  assert.match(await readFile(draft.markdownPath, "utf8"), /## 个人思考与方法沉淀/);

  const beforeSubmit = await service.listWeeklyVersions({ workspacePath, weekContainingDate: "2026-08-10" });
  assert.deepEqual(beforeSubmit.pendingReports.map((report) => report.weeklyReportId), [draft.weeklyReportId]);
  const submitted = await service.submitWeekly({
    workspacePath,
    operationId: "weekly-lifecycle-submit",
    weeklyReportId: draft.weeklyReportId
  });
  assert.equal(submitted.status, "submitted");
  await assert.rejects(
    service.submitWeekly({ workspacePath, operationId: "weekly-submit-again", weeklyReportId: draft.weeklyReportId }),
    { code: "INVALID_WEEKLY_STATUS" }
  );

  const revision = await service.editWeekly({
    workspacePath,
    operationId: "weekly-lifecycle-revise",
    weeklyReportId: submitted.weeklyReportId,
    markdown: `${submitted.content}\n修订说明：补充后续计划。\n`
  });
  assert.equal(revision.version, 2);
  assert.equal(revision.status, "draft");
  assert.equal(revision.basedOnWeeklyReportId, submitted.weeklyReportId);
  assert.equal(await readFile(submitted.markdownPath, "utf8"), submitted.content);
  const history = await service.listWeeklyVersions({ workspacePath, weekContainingDate: "2026-08-13" });
  assert.deepEqual(history.versions.map((report) => [report.version, report.status]), [[2, "draft"], [1, "submitted"]]);
  assert.deepEqual(history.pendingReports.map((report) => report.weeklyReportId), [revision.weeklyReportId]);
});

test("imports or saves externally modified weekly Markdown without overwriting versions", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-weekly-external-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const daily = await createConfirmedDaily(service, workspacePath, 250, "2026-08-13", "验证周报外部修改处理。");
  const prepared = await service.prepareWeekly({
    workspacePath,
    operationId: "weekly-external-prepare",
    weekContainingDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    strategyVersion: "weekly-v1",
    skippedLogDates: ["2026-08-10", "2026-08-11", "2026-08-12", "2026-08-14", "2026-08-15", "2026-08-16"]
  });
  const draft = await service.finalizeWeekly({
    workspacePath,
    operationId: "weekly-external-finalize",
    generationId: prepared.generationId,
    draft: weeklyDraft([daily.dailyDraftId]),
    conflicts: []
  });
  const external = `${draft.content}\n外部补充。\n`;
  await writeFile(draft.markdownPath, external, "utf8");

  const saved = await service.handleExternalWeekly({
    workspacePath,
    operationId: "weekly-external-copy",
    weeklyReportId: draft.weeklyReportId,
    action: "save_copy"
  });
  assert.equal(await readFile(saved.copyPath, "utf8"), external);
  const imported = await service.handleExternalWeekly({
    workspacePath,
    operationId: "weekly-external-import",
    weeklyReportId: draft.weeklyReportId,
    action: "import"
  });
  assert.equal(imported.version, 2);
  assert.equal(imported.status, "draft");
  assert.equal(imported.basedOnWeeklyReportId, draft.weeklyReportId);
  assert.equal(imported.content, external);
});

test("exposes the weekly workflow through MCP, CLI, and the plugin skill", async () => {
  const responses = await callMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]);
  const byName = Object.fromEntries(responses[0].result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.worklog_weekly_prepare.inputSchema.required, ["workspacePath", "operationId", "weekContainingDate", "timezone", "strategyVersion"]);
  assert.deepEqual(byName.worklog_weekly_finalize.inputSchema.properties.draft.properties.sections.minItems, 5);
  assert.deepEqual(byName.worklog_weekly_submit.inputSchema.required, ["workspacePath", "operationId", "weeklyReportId"]);

  const skill = await readFile(path.resolve(import.meta.dirname, "../skills/worklog-weekly/SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: worklog-weekly\n/);
  assert.match(skill, /worklog_weekly_prepare/);
  assert.match(skill, /MISSING_CONFIRMED_DAILIES/);
  assert.match(skill, /worklog_weekly_submit/);
  assert.match(skill, /explicitly asks|明确/);

  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-weekly-cli-"));
  const service = createWorklogService();
  await service.initializeWorkspace({ workspacePath });
  const daily = await createConfirmedDaily(service, workspacePath, 301, "2026-08-13", "从本地入口生成周报。");
  const preparedCall = await callCli(["weekly-prepare", "--input", "-"], {
    workspacePath,
    operationId: "weekly-cli-prepare",
    weekContainingDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    strategyVersion: "weekly-v1",
    skippedLogDates: ["2026-08-10", "2026-08-11", "2026-08-12", "2026-08-14", "2026-08-15", "2026-08-16"]
  });
  assert.equal(preparedCall.exitCode, 0, preparedCall.stderr);
  const prepared = JSON.parse(preparedCall.stdout);
  const finalizedCall = await callCli(["weekly-finalize", "--input", "-"], {
    workspacePath,
    operationId: "weekly-cli-finalize",
    generationId: prepared.generationId,
    draft: weeklyDraft([daily.dailyDraftId]),
    conflicts: []
  });
  assert.equal(finalizedCall.exitCode, 0, finalizedCall.stderr);
  const finalized = JSON.parse(finalizedCall.stdout);
  const submittedCall = await callCli(["weekly-submit", "--input", "-"], {
    workspacePath,
    operationId: "weekly-cli-submit",
    weeklyReportId: finalized.weeklyReportId
  });
  assert.equal(submittedCall.exitCode, 0, submittedCall.stderr);
  assert.equal(JSON.parse(submittedCall.stdout).status, "submitted");
});

async function createWeeklyLifecycle(service, workspacePath, sequence = 401) {
  const daily = await createConfirmedDaily(service, workspacePath, sequence, "2026-08-13", "验证快照生命周期。");
  const prepared = await service.prepareWeekly({
    workspacePath,
    operationId: `retention-weekly-prepare-${sequence}`,
    weekContainingDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    strategyVersion: "weekly-v1",
    skippedLogDates: ["2026-08-10", "2026-08-11", "2026-08-12", "2026-08-14", "2026-08-15", "2026-08-16"]
  });
  const report = await service.finalizeWeekly({
    workspacePath,
    operationId: `retention-weekly-finalize-${sequence}`,
    generationId: prepared.generationId,
    draft: weeklyDraft([daily.dailyDraftId]),
    conflicts: []
  });
  return { daily, report };
}

test("retains pending weekly snapshots and deletes them only at the seventh day after submission", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-retention-"));
  let currentTime = new Date("2026-08-20T00:00:00.000Z");
  const service = createWorklogService({ now: () => new Date(currentTime) });
  const initialized = await service.initializeWorkspace({ workspacePath });
  const { report } = await createWeeklyLifecycle(service, workspacePath);
  const [snapshot] = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));

  currentTime = new Date("2026-09-20T00:00:00.000Z");
  const pending = await service.cleanSnapshots({ workspacePath, operationId: "cleanup-pending" });
  assert.deepEqual(pending.retainedSnapshotIds, [snapshot.snapshot_id]);
  currentTime = new Date("2026-08-21T00:00:00.000Z");
  await service.submitWeekly({ workspacePath, operationId: "cleanup-submit", weeklyReportId: report.weeklyReportId });

  currentTime = new Date("2026-08-27T23:59:59.999Z");
  const beforeBoundary = await service.cleanSnapshots({ workspacePath, operationId: "cleanup-before-boundary" });
  assert.deepEqual(beforeBoundary.scheduledSnapshotIds, [snapshot.snapshot_id]);
  currentTime = new Date("2026-08-28T00:00:00.000Z");
  const atBoundary = await service.cleanSnapshots({ workspacePath, operationId: "cleanup-at-boundary" });
  assert.deepEqual(atBoundary.deletedSnapshotIds, [snapshot.snapshot_id]);
  const [deleted] = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));
  assert.equal(deleted.retention_status, "deleted");
  assert.equal("content" in deleted, false);
  assert.match(deleted.content_hash, /^[0-9a-f]{64}$/);
  assert.equal(deleted.log_date, "2026-08-13");
  assert.equal(deleted.source_title, "周报来源 401");
  assert.equal(deleted.work_item_ids.length, 1);
});

test("requires informed confirmation for early cleanup and keeps only minimum source metadata", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-early-cleanup-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  await createWeeklyLifecycle(service, workspacePath, 402);
  const [snapshot] = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));
  await assert.rejects(
    service.cleanSnapshots({ workspacePath, operationId: "early-cleanup-denied", snapshotIds: [snapshot.snapshot_id] }),
    { code: "USER_CONFIRMATION_REQUIRED" }
  );
  await service.cleanSnapshots({
    workspacePath,
    operationId: "early-cleanup-confirmed",
    snapshotIds: [snapshot.snapshot_id],
    userConfirmed: true
  });
  const [deleted] = JSON.parse(await readFile(path.join(initialized.libraryPath, "snapshots.json"), "utf8"));
  assert.equal(deleted.deletion_reason, "user_confirmed_early_cleanup");
  assert.equal("content" in deleted, false);
  assert.equal("cursor" in deleted, false);
  assert.equal(deleted.source_id, snapshot.source_id);
});

test("migrates v1 with a complete backup and rolls back when switching fails", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-migration-"));
  const initial = createWorklogService();
  const initialized = await initial.initializeWorkspace({ workspacePath });
  const manifestPath = path.join(initialized.libraryPath, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, schema_version: 1 }, null, 2)}\n`, { mode: 0o600 });
  const migrated = await initial.initializeWorkspace({ workspacePath });
  assert.equal(JSON.parse(await readFile(manifestPath, "utf8")).schema_version, 2);
  assert.equal(JSON.parse(await readFile(path.join(migrated.backupPath, "manifest.json"), "utf8")).schema_version, 1);

  const rollbackWorkspace = await mkdtemp(path.join(tmpdir(), "worklog-migration-rollback-"));
  const rollbackInitial = await initial.initializeWorkspace({ workspacePath: rollbackWorkspace });
  const rollbackManifestPath = path.join(rollbackInitial.libraryPath, "manifest.json");
  const rollbackManifest = JSON.parse(await readFile(rollbackManifestPath, "utf8"));
  await writeFile(rollbackManifestPath, `${JSON.stringify({ ...rollbackManifest, schema_version: 1 }, null, 2)}\n`, { mode: 0o600 });
  const failing = createWorklogService({ migrationHook: ({ stage }) => {
    if (stage === "after_backup") throw new Error("simulated switch failure");
  } });
  await assert.rejects(failing.initializeWorkspace({ workspacePath: rollbackWorkspace }), { code: "MIGRATION_FAILED" });
  assert.equal(JSON.parse(await readFile(rollbackManifestPath, "utf8")).schema_version, 1);
});

test("enters safe read-only mode on consistency failure while diagnostics and private export remain available", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-read-only-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  await writeFile(path.join(initialized.libraryPath, "sources.json"), "{}\n", "utf8");
  const diagnosis = await service.diagnoseLibrary({ workspacePath });
  assert.equal(diagnosis.readOnly, true);
  assert.match(diagnosis.readOnlyReason, /sources\.json/);
  await assert.rejects(service.includeSession({
    workspacePath,
    operationId: "read-only-write",
    logDate: "2026-08-13",
    timezone: "Asia/Shanghai",
    sourceSession: { title: "不应写入" },
    content: [{ kind: "fact", text: "不应写入损坏日志库" }]
  }), { code: "LIBRARY_READ_ONLY" });
  const exported = await service.exportLibrary({ workspacePath });
  assert.equal(exported.sensitiveContentIncluded, false);
});

test("uses private permissions and excludes snapshot and report bodies from default export", async () => {
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-private-export-"));
  const service = createWorklogService();
  const initialized = await service.initializeWorkspace({ workspacePath });
  await createWeeklyLifecycle(service, workspacePath, 403);
  assert.equal((await stat(initialized.libraryPath)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(initialized.libraryPath, "snapshots.json"))).mode & 0o777, 0o600);
  const exported = await service.exportLibrary({ workspacePath });
  assert.equal("content" in exported.snapshots[0], false);
  assert.equal("content" in exported.dailyDrafts[0], false);
  assert.equal("content" in exported.weeklyReports[0], false);
  await assert.rejects(service.exportLibrary({ workspacePath, includeSensitive: true }), { code: "USER_CONFIRMATION_REQUIRED" });
  const sensitive = await service.exportLibrary({ workspacePath, includeSensitive: true, userConfirmed: true });
  assert.equal(Array.isArray(sensitive.snapshots[0].content), true);
  assert.match(sensitive.weeklyReports[0].content, /周报/);
});

test("exposes lifecycle, diagnosis, and export through MCP and local fallback", async () => {
  const responses = await callMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }]);
  const byName = Object.fromEntries(responses[0].result.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.worklog_snapshots_clean.inputSchema.required, ["workspacePath", "operationId"]);
  assert.deepEqual(byName.worklog_library_diagnose.inputSchema.required, ["workspacePath"]);
  assert.equal(byName.worklog_library_export.inputSchema.properties.includeSensitive.default, false);
  const workspacePath = await mkdtemp(path.join(tmpdir(), "worklog-lifecycle-cli-"));
  await createWorklogService().initializeWorkspace({ workspacePath });
  const diagnosis = await callCli(["library-diagnose", "--input", "-"], { workspacePath });
  assert.equal(diagnosis.exitCode, 0, diagnosis.stderr);
  assert.equal(JSON.parse(diagnosis.stdout).readOnly, false);
  const exported = await callCli(["library-export", "--input", "-"], { workspacePath });
  assert.equal(exported.exitCode, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).sensitiveContentIncluded, false);
});
