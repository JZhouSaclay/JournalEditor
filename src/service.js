import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  cp,
  link,
  mkdir,
  open,
  readFile,
  rename,
  rm
} from "node:fs/promises";
import path from "node:path";

import { WorklogError } from "./errors.js";

const CONFIG_FILE = ".codex-worklog.json";
const DEFAULT_LIBRARY = ".codex-logs";
const SCHEMA_VERSION = 2;
const LIBRARY_JSON_FILES = [
  "sources.json",
  "snapshots.json",
  "operations.json",
  "work-items.json",
  "daily-drafts.json",
  "daily-generations.json",
  "weekly-reports.json",
  "weekly-generations.json"
];
const WORK_ITEM_SECTIONS = new Set(["content", "results", "thoughts", "risks", "nextSteps"]);
const WEEKLY_SECTION_HEADINGS = ["本周完成", "关键进展", "问题与风险", "下周计划", "个人思考与方法沉淀"];

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hash(value) {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function hashText(value) {
  return createHash("sha256").update(value).digest("hex");
}

function operationFingerprint(type, workspaceId, request, normalized = {}) {
  const { workspacePath: _workspacePath, operationId: _operationId, ...businessInput } = request;
  return hash({ type, workspaceId, ...businessInput, ...normalized });
}

function duplicateResult(prior, fingerprint, operationId) {
  if (!prior) return null;
  if (prior.input_fingerprint !== fingerprint) {
    throw new WorklogError("OPERATION_CONFLICT", "同一操作 ID 已用于不同输入", { operationId });
  }
  return { ...prior.result, duplicate: true };
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
}

async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicWriteJson(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporaryPath, filePath);
  await syncDirectory(path.dirname(filePath));
}

async function atomicCreateText(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(value, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporaryPath, filePath);
    await syncDirectory(path.dirname(filePath));
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function withLibraryLock(libraryPath, timeoutMs, action) {
  const lockPath = path.join(libraryPath, ".write.lock");
  const deadline = Date.now() + timeoutMs;
  let handle;
  while (!handle) {
    try {
      handle = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) {
        throw new WorklogError("LOCK_TIMEOUT", `日志库正被另一个写入操作占用：${libraryPath}`, { libraryPath, timeoutMs });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    await handle.writeFile(`${process.pid}\n`, "utf8");
    return await action();
  } finally {
    await handle.close();
    await rm(lockPath, { force: true });
  }
}

function requireString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new WorklogError("INVALID_REQUEST", `${field} 必须是非空字符串`, { field });
  }
}

function requireGeneratedString(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new WorklogError("INVALID_GENERATION_OUTPUT", `${field} 必须是非空字符串`);
  }
}

function requireLogDate(value) {
  requireString(value, "logDate");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new WorklogError("INVALID_REQUEST", "logDate 必须使用 YYYY-MM-DD 格式", { field: "logDate" });
  }
}

function requireTimezone(value) {
  requireString(value, "timezone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
  } catch {
    throw new WorklogError("INVALID_REQUEST", "timezone 必须是有效的 IANA 时区", { field: "timezone" });
  }
}

function addCalendarDays(logDate, days) {
  const date = new Date(`${logDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function resolveWeek(logDate) {
  requireLogDate(logDate);
  const day = new Date(`${logDate}T00:00:00Z`).getUTCDay();
  const weekStart = addCalendarDays(logDate, -(day === 0 ? 6 : day - 1));
  return {
    weekStart,
    weekEnd: addCalendarDays(weekStart, 6),
    logDates: Array.from({ length: 7 }, (_, index) => addCalendarDays(weekStart, index))
  };
}

function publicStatement(statement) {
  return {
    statementId: statement.statement_id,
    kind: statement.kind,
    text: statement.text,
    ...(statement.snapshot_ids ? { snapshotIds: statement.snapshot_ids } : {}),
    ...(statement.basis ? { basis: statement.basis } : {}),
    ...(statement.confidence ? { confidence: statement.confidence } : {}),
    ...(statement.user_confirmed !== undefined ? { userConfirmed: statement.user_confirmed } : {})
  };
}

function publicWorkItem(workItem) {
  return {
    workItemId: workItem.work_item_id,
    mergeKey: workItem.merge_key,
    ...(workItem.corrects_work_item_id ? { correctsWorkItemId: workItem.corrects_work_item_id } : {}),
    sections: Object.fromEntries(
      Object.entries(workItem.sections).map(([section, statements]) => [section, statements.map(publicStatement)])
    )
  };
}

function validateAndStoreStatement(statement, section, generation) {
  if (typeof statement.text !== "string" || statement.text.trim() === "") {
    throw new WorklogError("INVALID_GENERATION_OUTPUT", `${section} 中的陈述文本必须是非空字符串`);
  }
  if (statement.kind === "fact") {
    if (!Array.isArray(statement.snapshotIds) || statement.snapshotIds.length === 0) {
      throw new WorklogError("INVALID_GENERATION_OUTPUT", "事实陈述必须关联至少一个来源快照");
    }
    const invalidSnapshotIds = statement.snapshotIds.filter((snapshotId) => !generation.input_snapshot_ids.includes(snapshotId));
    if (invalidSnapshotIds.length > 0) {
      throw new WorklogError("INVALID_GENERATION_OUTPUT", "事实陈述引用了不属于本次生成的来源快照", { invalidSnapshotIds });
    }
  } else if (statement.kind === "inference") {
    if (typeof statement.basis !== "string" || statement.basis.trim() === "") {
      throw new WorklogError("INVALID_GENERATION_OUTPUT", "推断陈述必须提供依据");
    }
    if (!["low", "medium", "high"].includes(statement.confidence)) {
      throw new WorklogError("INVALID_GENERATION_OUTPUT", "推断陈述必须提供 low、medium 或 high 置信度");
    }
    if (statement.userConfirmed !== undefined && typeof statement.userConfirmed !== "boolean") {
      throw new WorklogError("INVALID_GENERATION_OUTPUT", "userConfirmed 必须是布尔值");
    }
  } else {
    throw new WorklogError("INVALID_GENERATION_OUTPUT", "陈述 kind 必须是 fact 或 inference");
  }
  return {
    statement_id: randomUUID(),
    kind: statement.kind,
    text: statement.text,
    ...(statement.kind === "fact" ? { snapshot_ids: [...new Set(statement.snapshotIds)] } : {}),
    ...(statement.kind === "inference" ? {
      basis: statement.basis,
      confidence: statement.confidence,
      user_confirmed: statement.userConfirmed ?? false
    } : {})
  };
}

function renderDailyMarkdown(logDate, draft) {
  const sections = draft.sections.map((section) => {
    const entries = section.entries.map((entry) => `- ${entry.text}`).join("\n");
    return `## ${section.heading}\n\n${entries}`;
  });
  return `# ${logDate} 日报\n\n${sections.join("\n\n")}\n`;
}

function publicDailyDraft(draft, libraryPath, content, externallyModified) {
  return {
    dailyDraftId: draft.daily_draft_id,
    logDate: draft.log_date,
    version: draft.version,
    status: draft.status,
    markdownPath: path.join(libraryPath, draft.markdown_path),
    checksum: draft.content_hash,
    content,
    externallyModified,
    ...(draft.generation_id ? { generationId: draft.generation_id } : {}),
    ...(draft.based_on_daily_draft_id ? { basedOnDailyDraftId: draft.based_on_daily_draft_id } : {}),
    ...(draft.origin ? { origin: draft.origin } : {}),
    createdAt: draft.created_at,
    ...(draft.confirmed_at ? { confirmedAt: draft.confirmed_at } : {}),
    ...(draft.superseded_at ? { supersededAt: draft.superseded_at } : {})
  };
}

function renderWeeklyMarkdown(weekStart, weekEnd, draft) {
  const sections = draft.sections.map((section) => {
    const entries = section.entries.length > 0
      ? section.entries.map((entry) => `- ${entry.text}`).join("\n")
      : "- 无";
    return `## ${section.heading}\n\n${entries}`;
  });
  return `# ${weekStart} 至 ${weekEnd} 周报\n\n${sections.join("\n\n")}\n`;
}

function publicWeeklyReport(report, libraryPath, content, externallyModified) {
  return {
    weeklyReportId: report.weekly_report_id,
    weekStart: report.week_start,
    weekEnd: report.week_end,
    timezone: report.timezone,
    version: report.version,
    status: report.status,
    markdownPath: path.join(libraryPath, report.markdown_path),
    checksum: report.content_hash,
    content,
    externallyModified,
    dailyDraftIds: report.daily_draft_ids,
    skippedLogDates: report.skipped_log_dates ?? [],
    ...(report.generation_id ? { generationId: report.generation_id } : {}),
    ...(report.based_on_weekly_report_id ? { basedOnWeeklyReportId: report.based_on_weekly_report_id } : {}),
    ...(report.origin ? { origin: report.origin } : {}),
    createdAt: report.created_at,
    ...(report.submitted_at ? { submittedAt: report.submitted_at } : {})
  };
}

function publicBatch(batch, snapshots, sources) {
  return {
    batchId: batch.batch_id,
    retryCount: batch.retry_count,
    snapshots: batch.snapshot_ids.map((snapshotId) => {
      const snapshot = snapshots.find((item) => item.snapshot_id === snapshotId);
      const source = sources.find((item) => item.source_id === snapshot.source_id);
      return {
        snapshotId: snapshot.snapshot_id,
        sourceSessionId: snapshot.source_id,
        sourceTitle: source?.title ?? null,
        includedAt: snapshot.included_at,
        content: snapshot.content
      };
    })
  };
}

function resolveLibraryPath(workspacePath, configuredPath = DEFAULT_LIBRARY) {
  return path.resolve(workspacePath, configuredPath);
}

function backupSuffix(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

export function createWorklogService({ lockTimeoutMs = 1000, now = () => new Date(), migrationHook } = {}) {
  async function migrateLibrary(libraryPath, manifest) {
    if (manifest.schema_version === SCHEMA_VERSION) return null;
    if (manifest.schema_version !== 1) {
      throw new WorklogError("UNSUPPORTED_SCHEMA_VERSION", "日志库格式版本不受支持", {
        actualSchemaVersion: manifest.schema_version,
        supportedSchemaVersion: SCHEMA_VERSION,
        libraryPath
      });
    }
    const parent = path.dirname(libraryPath);
    const name = path.basename(libraryPath);
    const suffix = `${backupSuffix(now())}-${randomUUID()}`;
    const stagedPath = path.join(parent, `.${name}.migration-${suffix}`);
    const backupPath = path.join(parent, `${name}.backup-v1-${suffix}`);
    let originalMoved = false;
    try {
      await cp(libraryPath, stagedPath, { recursive: true, force: false, filter: (source) => path.basename(source) !== ".write.lock" });
      const stagedManifestPath = path.join(stagedPath, "manifest.json");
      await atomicWriteJson(stagedManifestPath, {
        ...manifest,
        schema_version: SCHEMA_VERSION,
        migrated_at: now().toISOString(),
        migrated_from: manifest.schema_version,
        read_only: false
      });
      for (const fileName of LIBRARY_JSON_FILES) {
        const value = await readJson(path.join(stagedPath, fileName));
        if (!Array.isArray(value)) throw new Error(`${fileName} 必须包含 JSON 数组`);
      }
      if (migrationHook) await migrationHook({ stage: "before_switch", stagedPath, backupPath });
      await rename(libraryPath, backupPath);
      originalMoved = true;
      if (migrationHook) await migrationHook({ stage: "after_backup", stagedPath, backupPath });
      await rename(stagedPath, libraryPath);
      await syncDirectory(parent);
      return backupPath;
    } catch (error) {
      await rm(stagedPath, { recursive: true, force: true });
      if (originalMoved) {
        try {
          await rename(backupPath, libraryPath);
          await syncDirectory(parent);
        } catch (rollbackError) {
          throw new WorklogError("MIGRATION_ROLLBACK_FAILED", "日志库升级失败，且旧库自动恢复失败", {
            libraryPath,
            backupPath,
            cause: error.message,
            rollbackCause: rollbackError.message
          });
        }
      }
      throw new WorklogError("MIGRATION_FAILED", "日志库升级失败，已恢复旧库", { libraryPath, cause: error.message });
    }
  }

  async function markReadOnly(libraryPath, manifest, reason) {
    const readOnlyManifest = {
      ...manifest,
      read_only: true,
      read_only_reason: reason,
      read_only_since: manifest.read_only_since ?? now().toISOString()
    };
    await atomicWriteJson(path.join(libraryPath, "manifest.json"), readOnlyManifest);
    return readOnlyManifest;
  }

  async function validateLibrary(libraryPath, manifest, { persistFailure = true } = {}) {
    const failures = [];
    if (manifest.schema_version !== SCHEMA_VERSION) failures.push(`schema_version 应为 ${SCHEMA_VERSION}`);
    for (const fileName of LIBRARY_JSON_FILES) {
      try {
        const value = await readJson(path.join(libraryPath, fileName));
        if (!Array.isArray(value)) failures.push(`${fileName} 不是数组`);
      } catch (error) {
        failures.push(`${fileName}: ${error.code === "ENOENT" ? "文件缺失" : "无法读取或解析"}`);
      }
    }
    if (failures.length > 0 && persistFailure && !manifest.read_only) {
      await markReadOnly(libraryPath, manifest, failures.join("; "));
    }
    return failures;
  }

  async function initializeWorkspace({ workspacePath, libraryPath: requestedLibraryPath } = {}) {
    requireString(workspacePath, "workspacePath");
    const absoluteWorkspacePath = path.resolve(workspacePath);
    await mkdir(absoluteWorkspacePath, { recursive: true, mode: 0o700 });
    const configPath = path.join(absoluteWorkspacePath, CONFIG_FILE);
    const existingConfig = await readJson(configPath, null);

    if (existingConfig) {
      const libraryPath = resolveLibraryPath(absoluteWorkspacePath, existingConfig.library_path);
      try {
        await access(libraryPath);
      } catch (error) {
        if (error.code === "ENOENT") {
          throw new WorklogError("LIBRARY_NOT_FOUND", `配置指向的日志库不存在：${libraryPath}`, { libraryPath });
        }
        throw error;
      }
      let manifest = await readJson(path.join(libraryPath, "manifest.json"));
      if (manifest.workspace_id !== existingConfig.workspace_id) {
        throw new WorklogError("WORKSPACE_OWNERSHIP_CONFLICT", "工作区配置与日志库归属不一致", {
          expectedWorkspaceId: existingConfig.workspace_id,
          actualWorkspaceId: manifest.workspace_id,
          libraryPath
        });
      }
      const backupPath = await migrateLibrary(libraryPath, manifest);
      if (backupPath) manifest = await readJson(path.join(libraryPath, "manifest.json"));
      await chmod(libraryPath, 0o700);
      const failures = await validateLibrary(libraryPath, manifest);
      return {
        workspaceId: manifest.workspace_id,
        libraryPath,
        created: false,
        readOnly: failures.length > 0 || manifest.read_only === true,
        ...(backupPath ? { backupPath } : {})
      };
    }

    const configuredLibraryPath = requestedLibraryPath ?? DEFAULT_LIBRARY;
    const libraryPath = resolveLibraryPath(absoluteWorkspacePath, configuredLibraryPath);
    const workspaceId = randomUUID();
    await mkdir(libraryPath, { recursive: true, mode: 0o700 });

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const manifestPath = path.join(libraryPath, "manifest.json");
      const existingManifest = await readJson(manifestPath, null);
      if (existingManifest) {
        throw new WorklogError("WORKSPACE_OWNERSHIP_CONFLICT", "现有日志库已归属于另一个工作区", {
          actualWorkspaceId: existingManifest.workspace_id,
          libraryPath
        });
      }
      const createdAt = now().toISOString();
      await atomicWriteJson(manifestPath, { schema_version: SCHEMA_VERSION, workspace_id: workspaceId, created_at: createdAt });
      await atomicWriteJson(path.join(libraryPath, "sources.json"), []);
      await atomicWriteJson(path.join(libraryPath, "snapshots.json"), []);
      await atomicWriteJson(path.join(libraryPath, "operations.json"), []);
      await atomicWriteJson(path.join(libraryPath, "work-items.json"), []);
      await atomicWriteJson(path.join(libraryPath, "daily-drafts.json"), []);
      await atomicWriteJson(path.join(libraryPath, "daily-generations.json"), []);
      await atomicWriteJson(path.join(libraryPath, "weekly-reports.json"), []);
      await atomicWriteJson(path.join(libraryPath, "weekly-generations.json"), []);
      await atomicWriteJson(configPath, { workspace_id: workspaceId, library_path: configuredLibraryPath });
      await chmod(libraryPath, 0o700);
      return { workspaceId, libraryPath, created: true, readOnly: false };
    });
  }

  async function locateWorkspace(workspacePath, { write = false, validate = true } = {}) {
    requireString(workspacePath, "workspacePath");
    const absoluteWorkspacePath = path.resolve(workspacePath);
    const config = await readJson(path.join(absoluteWorkspacePath, CONFIG_FILE), null);
    if (!config) throw new WorklogError("WORKSPACE_NOT_INITIALIZED", "当前工作区尚未初始化日志库");
    const libraryPath = resolveLibraryPath(absoluteWorkspacePath, config.library_path);
    let manifest = await readJson(path.join(libraryPath, "manifest.json"), null);
    if (!manifest) throw new WorklogError("LIBRARY_NOT_FOUND", `配置指向的日志库不存在：${libraryPath}`, { libraryPath });
    if (manifest.workspace_id !== config.workspace_id) {
      throw new WorklogError("WORKSPACE_OWNERSHIP_CONFLICT", "工作区配置与日志库归属不一致", { libraryPath });
    }
    const failures = validate ? await validateLibrary(libraryPath, manifest) : [];
    if (failures.length > 0) manifest = await readJson(path.join(libraryPath, "manifest.json"));
    if (write && manifest.read_only) {
      throw new WorklogError("LIBRARY_READ_ONLY", "日志库一致性校验失败，当前处于安全只读状态", {
        libraryPath,
        reason: manifest.read_only_reason
      });
    }
    return { workspaceId: config.workspace_id, libraryPath, manifest, failures };
  }

  async function includeSession(request = {}) {
    for (const field of ["workspacePath", "operationId", "logDate", "timezone"]) requireString(request[field], field);
    const inclusionMode = request.mode ?? "incremental";
    if (!["incremental", "full"].includes(inclusionMode)) {
      throw new WorklogError("INVALID_REQUEST", "mode 必须是 incremental 或 full", { field: "mode" });
    }
    if (!request.sourceSession || typeof request.sourceSession !== "object") {
      throw new WorklogError("INVALID_REQUEST", "sourceSession 必须是对象", { field: "sourceSession" });
    }
    if (!Array.isArray(request.content) || request.content.length === 0) {
      throw new WorklogError("INVALID_REQUEST", "content 必须是非空数组", { field: "content" });
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const {
      workspacePath: _workspacePath,
      operationId: _operationId,
      mode: _mode,
      ...businessInput
    } = request;
    const fingerprint = hash({ type: "include_session", workspaceId, mode: inclusionMode, ...businessInput });

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "include_session");
      if (prior) {
        if (prior.input_fingerprint !== fingerprint) {
          throw new WorklogError("OPERATION_CONFLICT", "同一操作 ID 已用于不同的纳入输入", { operationId: request.operationId });
        }
        return { ...prior.result, duplicate: true };
      }

      const sourcesPath = path.join(libraryPath, "sources.json");
      const snapshotsPath = path.join(libraryPath, "snapshots.json");
      const sources = await readJson(sourcesPath, []);
      const snapshots = await readJson(snapshotsPath, []);
      const requestedSourceId = request.sourceSession.sourceId;
      let source = requestedSourceId ? sources.find((item) => item.source_id === requestedSourceId) : null;
      if (requestedSourceId && !source) {
        throw new WorklogError("SOURCE_SESSION_NOT_FOUND", "指定的本地源会话不存在", { sourceSessionId: requestedSourceId });
      }
      if (!source && request.sourceSession.externalThreadId) {
        source = sources.find((item) => item.external_thread_id === request.sourceSession.externalThreadId);
      }
      if (!source) {
        source = {
          source_id: randomUUID(),
          external_thread_id: request.sourceSession.externalThreadId ?? null,
          title: request.sourceSession.title ?? null,
          cursor: request.cursor ?? null,
          created_at: now().toISOString()
        };
        sources.push(source);
      } else {
        source.cursor = request.cursor ?? source.cursor;
        if (request.sourceSession.title !== undefined) source.title = request.sourceSession.title;
      }

      const snapshot = {
        snapshot_id: randomUUID(),
        log_date: request.logDate,
        timezone: request.timezone,
        source_id: source.source_id,
        included_at: now().toISOString(),
        inclusion_mode: inclusionMode,
        incremental_range: inclusionMode === "full" ? null : request.cursor ?? null,
        cursor: request.cursor ?? null,
        content: request.content,
        content_hash: hash(request.content),
        retention_status: "retained"
      };
      snapshots.push(snapshot);
      const result = { workspaceId, sourceSessionId: source.source_id, snapshotId: snapshot.snapshot_id, duplicate: false };
      operations.push({
        operation_id: request.operationId,
        type: "include_session",
        input_fingerprint: fingerprint,
        result,
        completed_at: now().toISOString()
      });
      await atomicWriteJson(sourcesPath, sources);
      await atomicWriteJson(snapshotsPath, snapshots);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function prepareDaily(request = {}) {
    for (const field of ["workspacePath", "operationId", "strategyVersion"]) requireString(request[field], field);
    requireLogDate(request.logDate);
    const maxSnapshotsPerBatch = request.maxSnapshotsPerBatch ?? 8;
    if (!Number.isInteger(maxSnapshotsPerBatch) || maxSnapshotsPerBatch < 1) {
      throw new WorklogError("INVALID_REQUEST", "maxSnapshotsPerBatch 必须是正整数", { field: "maxSnapshotsPerBatch" });
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("prepare_daily", workspaceId, request, {
      maxSnapshotsPerBatch,
      modelId: request.modelId ?? "unknown"
    });

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const generationsPath = path.join(libraryPath, "daily-generations.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "prepare_daily");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;

      const snapshots = (await readJson(path.join(libraryPath, "snapshots.json"), []))
        .filter((snapshot) => snapshot.log_date === request.logDate && snapshot.retention_status !== "deleted");
      if (snapshots.length === 0) {
        throw new WorklogError("NO_INCLUSION_SNAPSHOTS", "指定日志日没有可用于生成日报的纳入快照", { logDate: request.logDate });
      }
      const sources = await readJson(path.join(libraryPath, "sources.json"), []);
      const generationId = randomUUID();
      const batches = [];
      for (let index = 0; index < snapshots.length; index += maxSnapshotsPerBatch) {
        batches.push({
          batch_id: randomUUID(),
          snapshot_ids: snapshots.slice(index, index + maxSnapshotsPerBatch).map((snapshot) => snapshot.snapshot_id),
          status: "pending",
          retry_count: 0,
          validation_failures: []
        });
      }
      const generation = {
        generation_id: generationId,
        type: "daily",
        log_date: request.logDate,
        input_snapshot_ids: snapshots.map((snapshot) => snapshot.snapshot_id),
        input_hash: hash(snapshots.map((snapshot) => ({ snapshot_id: snapshot.snapshot_id, content_hash: snapshot.content_hash }))),
        strategy_version: request.strategyVersion,
        model_id: request.modelId ?? "unknown",
        status: "extracting",
        batches,
        work_items: [],
        conflicts: [],
        excluded_inputs: [],
        validation_results: [],
        retry_count: 0,
        created_at: now().toISOString(),
        output_version: null
      };
      const generations = await readJson(generationsPath, []);
      generations.push(generation);
      const firstBatch = batches[0];
      const result = {
        workspaceId,
        generationId,
        logDate: request.logDate,
        inputHash: generation.input_hash,
        batch: publicBatch(firstBatch, snapshots, sources),
        remainingBatchCount: batches.length - 1,
        duplicate: false
      };
      operations.push({
        operation_id: request.operationId,
        type: "prepare_daily",
        input_fingerprint: fingerprint,
        result,
        completed_at: now().toISOString()
      });
      await atomicWriteJson(generationsPath, generations);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function saveDailyBatch(request = {}) {
    for (const field of ["workspacePath", "operationId", "generationId", "batchId"]) requireString(request[field], field);
    const modes = [Array.isArray(request.workItems) && request.workItems.length > 0, Boolean(request.failure), Boolean(request.exclude)];
    if (modes.filter(Boolean).length !== 1) {
      throw new WorklogError("INVALID_REQUEST", "必须且只能提供 workItems、failure 或 exclude 其中一种批次结果");
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("save_daily_batch", workspaceId, request);

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const generationsPath = path.join(libraryPath, "daily-generations.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "save_daily_batch");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const generations = await readJson(generationsPath, []);
      const generationIndex = generations.findIndex((item) => item.generation_id === request.generationId);
      const generation = generations[generationIndex];
      if (!generation) throw new WorklogError("GENERATION_NOT_FOUND", "指定的日报生成记录不存在", { generationId: request.generationId });
      const batch = generation.batches.find((item) => item.batch_id === request.batchId);
      if (!batch) throw new WorklogError("BATCH_NOT_FOUND", "指定的日报生成批次不存在", { batchId: request.batchId });
      if (["completed", "excluded"].includes(batch.status)) {
        throw new WorklogError("BATCH_ALREADY_RESOLVED", "指定批次已经完成或排除", { batchId: batch.batch_id, status: batch.status });
      }
      if (batch.validation_failures.length >= 2 && request.workItems) {
        throw new WorklogError("GENERATION_REPAIR_LIMIT", "结构化输出已达到最多两次自动修复上限", {
          generationId: generation.generation_id,
          batchId: batch.batch_id,
          repairAttempts: batch.validation_failures.length
        });
      }
      const snapshots = await readJson(path.join(libraryPath, "snapshots.json"), []);
      const sources = await readJson(path.join(libraryPath, "sources.json"), []);

      if (request.failure) {
        requireString(request.failure.code, "failure.code");
        requireString(request.failure.message, "failure.message");
        batch.status = "failed";
        batch.retry_count += 1;
        batch.last_failure = {
          code: request.failure.code,
          message: request.failure.message,
          recorded_at: now().toISOString()
        };
        generation.retry_count += 1;
        generation.status = "incomplete";
        generation.updated_at = now().toISOString();
        const result = {
          generationId: generation.generation_id,
          batchId: batch.batch_id,
          status: generation.status,
          retryBatch: publicBatch(batch, snapshots, sources),
          workItems: generation.work_items.map(publicWorkItem),
          excludedInputs: generation.excluded_inputs,
          duplicate: false
        };
        operations.push({
          operation_id: request.operationId,
          type: "save_daily_batch",
          input_fingerprint: fingerprint,
          result,
          completed_at: now().toISOString()
        });
        await atomicWriteJson(generationsPath, generations);
        await atomicWriteJson(operationsPath, operations);
        return result;
      }

      if (request.exclude) {
        if (request.exclude.userConfirmed !== true) {
          throw new WorklogError("USER_CONFIRMATION_REQUIRED", "排除失败输入必须由用户明确确认");
        }
        requireString(request.exclude.reason, "exclude.reason");
        batch.status = "excluded";
        generation.excluded_inputs.push({
          batch_id: batch.batch_id,
          snapshot_ids: batch.snapshot_ids,
          reason: request.exclude.reason,
          user_confirmed: true,
          excluded_at: now().toISOString()
        });
      } else {
        const candidate = structuredClone(generation);
        const candidateBatch = candidate.batches.find((item) => item.batch_id === request.batchId);
        try {
          for (const requestedItem of request.workItems) {
            requireGeneratedString(requestedItem.mergeKey, "workItems[].mergeKey");
            const unsupportedFields = Object.keys(requestedItem).filter((field) => !WORK_ITEM_SECTIONS.has(field) && !["mergeKey", "correctsWorkItemId"].includes(field));
            if (unsupportedFields.length > 0) {
              throw new WorklogError("INVALID_GENERATION_OUTPUT", "工作事项包含不受支持的栏目", { unsupportedFields });
            }
            let workItem = candidate.work_items.find((item) => item.merge_key === requestedItem.mergeKey);
            if (!workItem) {
              workItem = { work_item_id: randomUUID(), merge_key: requestedItem.mergeKey, sections: {} };
              candidate.work_items.push(workItem);
            }
            if (requestedItem.correctsWorkItemId !== undefined) {
              requireGeneratedString(requestedItem.correctsWorkItemId, "workItems[].correctsWorkItemId");
              const correctedItem = candidate.work_items.find((item) => item.work_item_id === requestedItem.correctsWorkItemId);
              if (!correctedItem || correctedItem.work_item_id === workItem.work_item_id) {
                throw new WorklogError("INVALID_GENERATION_OUTPUT", "修正事项必须关联当前生成中的另一个既有工作事项");
              }
              workItem.corrects_work_item_id = correctedItem.work_item_id;
            }
            for (const [section, statements] of Object.entries(requestedItem)) {
              if (["mergeKey", "correctsWorkItemId"].includes(section) || statements === undefined || !Array.isArray(statements) || statements.length === 0) continue;
              workItem.sections[section] ??= [];
              for (const statement of statements) {
                workItem.sections[section].push(validateAndStoreStatement(statement, section, candidate));
              }
            }
          }
          if (candidate.work_items.some((workItem) => !Array.isArray(workItem.sections.content) || workItem.sections.content.length === 0)) {
            throw new WorklogError("INVALID_GENERATION_OUTPUT", "每个工作事项合并后的工作内容必须是非空数组");
          }
          if (request.conflicts !== undefined && !Array.isArray(request.conflicts)) {
            throw new WorklogError("INVALID_GENERATION_OUTPUT", "conflicts 必须是数组");
          }
          for (const conflict of request.conflicts ?? []) {
            requireGeneratedString(conflict.description, "conflicts[].description");
            candidate.conflicts.push({
              conflict_id: randomUUID(),
              description: conflict.description,
              resolved: conflict.resolved === true
            });
          }
        } catch (error) {
          if (!(error instanceof WorklogError) || error.code !== "INVALID_GENERATION_OUTPUT") throw error;
          const repairAttempt = batch.validation_failures.length + 1;
          batch.validation_failures.push({ message: error.message, recorded_at: now().toISOString() });
          generation.validation_results.push({
            stage: "extract_batch",
            batch_id: batch.batch_id,
            valid: false,
            message: error.message,
            repair_attempt: repairAttempt,
            checked_at: now().toISOString()
          });
          generation.updated_at = now().toISOString();
          await atomicWriteJson(generationsPath, generations);
          throw new WorklogError(error.code, error.message, {
            ...error.details,
            generationId: generation.generation_id,
            batchId: batch.batch_id,
            repairAttempt,
            retryAllowed: repairAttempt < 2
          });
        }
        candidateBatch.status = "completed";
        candidate.validation_results.push({
          stage: "extract_batch",
          batch_id: candidateBatch.batch_id,
          valid: true,
          checked_at: now().toISOString()
        });
        generations[generationIndex] = candidate;
      }
      const savedGeneration = generations[generationIndex];
      savedGeneration.status = savedGeneration.batches.every((item) => ["completed", "excluded"].includes(item.status)) ? "ready" : "extracting";
      savedGeneration.updated_at = now().toISOString();
      const nextBatch = savedGeneration.batches.find((item) => ["pending", "failed"].includes(item.status));
      const result = {
        generationId: savedGeneration.generation_id,
        batchId: request.batchId,
        status: savedGeneration.status,
        workItems: savedGeneration.work_items.map(publicWorkItem),
        excludedInputs: savedGeneration.excluded_inputs,
        ...(nextBatch ? { nextBatch: publicBatch(nextBatch, snapshots, sources) } : {}),
        duplicate: false
      };
      operations.push({
        operation_id: request.operationId,
        type: "save_daily_batch",
        input_fingerprint: fingerprint,
        result,
        completed_at: now().toISOString()
      });
      await atomicWriteJson(generationsPath, generations);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function finalizeDaily(request = {}) {
    for (const field of ["workspacePath", "operationId", "generationId"]) requireString(request[field], field);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("finalize_daily", workspaceId, request);

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const generationsPath = path.join(libraryPath, "daily-generations.json");
      const draftsPath = path.join(libraryPath, "daily-drafts.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "finalize_daily");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const generations = await readJson(generationsPath, []);
      const generation = generations.find((item) => item.generation_id === request.generationId);
      if (!generation) throw new WorklogError("GENERATION_NOT_FOUND", "指定的日报生成记录不存在", { generationId: request.generationId });
      if (generation.status !== "ready") {
        throw new WorklogError("GENERATION_INCOMPLETE", "所有必需批次完成前不能生成日报成稿", { status: generation.status });
      }
      const statements = generation.work_items.flatMap((item) => Object.values(item.sections).flat());
      const statementIds = new Set(statements.map((statement) => statement.statement_id));
      const unresolvedConflicts = generation.conflicts.filter((conflict) => !conflict.resolved);
      const referencedStatementIds = new Set();
      const priorFinalizeFailures = generation.validation_results.filter((result) => result.stage === "finalize" && !result.valid).length;
      if (priorFinalizeFailures >= 2) {
        throw new WorklogError("GENERATION_REPAIR_LIMIT", "日报成稿已达到最多两次自动修复上限", {
          generationId: generation.generation_id,
          repairAttempts: priorFinalizeFailures
        });
      }
      try {
        if (!request.draft || !Array.isArray(request.draft.sections) || request.draft.sections.length === 0) {
          throw new WorklogError("INVALID_GENERATION_OUTPUT", "draft.sections 必须是非空数组");
        }
        for (const section of request.draft.sections) {
          requireGeneratedString(section.heading, "draft.sections[].heading");
          if (!Array.isArray(section.entries) || section.entries.length === 0) {
            throw new WorklogError("INVALID_GENERATION_OUTPUT", "日报成稿栏目不能是空栏目");
          }
          for (const entry of section.entries) {
            requireGeneratedString(entry.text, "draft.sections[].entries[].text");
            if (!Array.isArray(entry.evidenceStatementIds) || entry.evidenceStatementIds.length === 0 || entry.evidenceStatementIds.some((id) => !statementIds.has(id))) {
              throw new WorklogError("INVALID_GENERATION_OUTPUT", "日报成稿的每条陈述必须关联有效的明细依据");
            }
            for (const statementId of entry.evidenceStatementIds) referencedStatementIds.add(statementId);
          }
        }
      } catch (error) {
        if (!(error instanceof WorklogError) || error.code !== "INVALID_GENERATION_OUTPUT") throw error;
        const repairAttempt = priorFinalizeFailures + 1;
        generation.validation_results.push({
          stage: "finalize",
          valid: false,
          message: error.message,
          repair_attempt: repairAttempt,
          checked_at: now().toISOString()
        });
        generation.updated_at = now().toISOString();
        await atomicWriteJson(generationsPath, generations);
        throw new WorklogError(error.code, error.message, {
          ...error.details,
          generationId: generation.generation_id,
          repairAttempt,
          retryAllowed: repairAttempt < 2
        });
      }
      const unconfirmedInferences = statements.filter((statement) => (
        referencedStatementIds.has(statement.statement_id)
        && statement.kind === "inference"
        && !statement.user_confirmed
      ));
      if (unresolvedConflicts.length > 0 || unconfirmedInferences.length > 0) {
        throw new WorklogError("GENERATION_BLOCKED", "未解决冲突或成稿引用的未确认推断存在时不能生成日报成稿", {
          unresolvedConflictCount: unresolvedConflicts.length,
          unconfirmedInferenceCount: unconfirmedInferences.length
        });
      }
      const drafts = await readJson(draftsPath, []);
      const version = drafts.filter((draft) => draft.log_date === generation.log_date).reduce((maximum, draft) => Math.max(maximum, draft.version), 0) + 1;
      const markdown = renderDailyMarkdown(generation.log_date, request.draft);
      const relativePath = path.join("reports", "daily", generation.log_date, `v${version}.md`);
      const markdownPath = path.join(libraryPath, relativePath);
      await atomicCreateText(markdownPath, markdown);
      const createdAt = now().toISOString();
      const draft = {
        daily_draft_id: randomUUID(),
        log_date: generation.log_date,
        version,
        status: "draft",
        markdown_path: relativePath,
        content_hash: hashText(markdown),
        generation_id: generation.generation_id,
        evidence_statement_ids: request.draft.sections.flatMap((section) => section.entries.flatMap((entry) => entry.evidenceStatementIds)),
        created_at: createdAt
      };
      drafts.push(draft);
      const storedWorkItems = await readJson(path.join(libraryPath, "work-items.json"), []);
      storedWorkItems.push(...generation.work_items.map((item) => ({ ...item, log_date: generation.log_date, generation_id: generation.generation_id })));
      generation.status = "completed";
      generation.output_version = version;
      generation.output_checksum = draft.content_hash;
      generation.completed_at = createdAt;
      generation.validation_results.push({ stage: "finalize", valid: true, checked_at: createdAt });
      const result = {
        generationId: generation.generation_id,
        dailyDraftId: draft.daily_draft_id,
        logDate: draft.log_date,
        version,
        status: draft.status,
        markdownPath,
        checksum: draft.content_hash,
        duplicate: false
      };
      operations.push({
        operation_id: request.operationId,
        type: "finalize_daily",
        input_fingerprint: fingerprint,
        result,
        completed_at: createdAt
      });
      await atomicWriteJson(path.join(libraryPath, "work-items.json"), storedWorkItems);
      await atomicWriteJson(draftsPath, drafts);
      await atomicWriteJson(generationsPath, generations);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function listDailyVersions(request = {}) {
    requireString(request.workspacePath, "workspacePath");
    requireLogDate(request.logDate);
    const { libraryPath } = await locateWorkspace(request.workspacePath);
    const drafts = await readJson(path.join(libraryPath, "daily-drafts.json"), []);
    const matchingDrafts = drafts
      .filter((draft) => draft.log_date === request.logDate)
      .sort((left, right) => right.version - left.version);
    const versions = await Promise.all(matchingDrafts.map(async (draft) => {
      const content = await readFile(path.join(libraryPath, draft.markdown_path), "utf8");
      return publicDailyDraft(draft, libraryPath, content, hashText(content) !== draft.content_hash);
    }));
    return {
      logDate: request.logDate,
      currentConfirmedDailyDraftId: versions.find((draft) => draft.status === "confirmed")?.dailyDraftId ?? null,
      versions
    };
  }

  async function createDerivedDailyDraft(request, type, content, origin) {
    for (const field of ["workspacePath", "operationId", "dailyDraftId"]) requireString(request[field], field);
    requireString(content, "markdown");
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint(type, workspaceId, request);

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const draftsPath = path.join(libraryPath, "daily-drafts.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === type);
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const drafts = await readJson(draftsPath, []);
      const source = drafts.find((draft) => draft.daily_draft_id === request.dailyDraftId);
      if (!source) throw new WorklogError("DAILY_DRAFT_NOT_FOUND", "指定的日报版本不存在", { dailyDraftId: request.dailyDraftId });
      const sourcePath = path.join(libraryPath, source.markdown_path);
      const sourceContent = await readFile(sourcePath, "utf8");
      const actualHash = hashText(sourceContent);
      if (actualHash !== source.content_hash) {
        throw new WorklogError("EXTERNAL_MODIFICATION", "日报 Markdown 已被外部修改；请先导入修改或另存副本", {
          dailyDraftId: source.daily_draft_id,
          markdownPath: sourcePath,
          expectedChecksum: source.content_hash,
          actualChecksum: actualHash
        });
      }
      const version = drafts.filter((draft) => draft.log_date === source.log_date)
        .reduce((maximum, draft) => Math.max(maximum, draft.version), 0) + 1;
      const relativePath = path.join("reports", "daily", source.log_date, `v${version}.md`);
      const markdownPath = path.join(libraryPath, relativePath);
      await atomicCreateText(markdownPath, content);
      const createdAt = now().toISOString();
      const draft = {
        daily_draft_id: randomUUID(),
        log_date: source.log_date,
        version,
        status: "draft",
        markdown_path: relativePath,
        content_hash: hashText(content),
        based_on_daily_draft_id: source.daily_draft_id,
        evidence_statement_ids: source.evidence_statement_ids ?? [],
        origin,
        created_at: createdAt
      };
      drafts.push(draft);
      const result = {
        dailyDraftId: draft.daily_draft_id,
        basedOnDailyDraftId: source.daily_draft_id,
        logDate: draft.log_date,
        version,
        status: draft.status,
        origin,
        markdownPath,
        checksum: draft.content_hash,
        duplicate: false
      };
      operations.push({
        operation_id: request.operationId,
        type,
        input_fingerprint: fingerprint,
        result,
        completed_at: createdAt
      });
      await atomicWriteJson(draftsPath, drafts);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function editDaily(request = {}) {
    return createDerivedDailyDraft(request, "edit_daily", request.markdown, "edit");
  }

  async function confirmDaily(request = {}) {
    for (const field of ["workspacePath", "operationId", "dailyDraftId"]) requireString(request[field], field);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("confirm_daily", workspaceId, request);

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const draftsPath = path.join(libraryPath, "daily-drafts.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "confirm_daily");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const drafts = await readJson(draftsPath, []);
      const target = drafts.find((draft) => draft.daily_draft_id === request.dailyDraftId);
      if (!target) throw new WorklogError("DAILY_DRAFT_NOT_FOUND", "指定的日报版本不存在", { dailyDraftId: request.dailyDraftId });
      const markdownPath = path.join(libraryPath, target.markdown_path);
      const content = await readFile(markdownPath, "utf8");
      const actualHash = hashText(content);
      if (actualHash !== target.content_hash) {
        throw new WorklogError("EXTERNAL_MODIFICATION", "日报 Markdown 已被外部修改；确认已停止", {
          dailyDraftId: target.daily_draft_id,
          markdownPath,
          expectedChecksum: target.content_hash,
          actualChecksum: actualHash
        });
      }
      if (target.status === "superseded") {
        throw new WorklogError("INVALID_DAILY_STATUS", "已取代的日报版本不能重新确认；请从它创建新草稿", { dailyDraftId: target.daily_draft_id });
      }
      const confirmedAt = now().toISOString();
      for (const draft of drafts) {
        if (draft.log_date === target.log_date && draft.status === "confirmed" && draft.daily_draft_id !== target.daily_draft_id) {
          draft.status = "superseded";
          draft.superseded_at = confirmedAt;
        }
      }
      target.status = "confirmed";
      target.confirmed_at = confirmedAt;
      delete target.superseded_at;
      const result = {
        dailyDraftId: target.daily_draft_id,
        logDate: target.log_date,
        version: target.version,
        status: target.status,
        markdownPath,
        checksum: target.content_hash,
        duplicate: false
      };
      operations.push({
        operation_id: request.operationId,
        type: "confirm_daily",
        input_fingerprint: fingerprint,
        result,
        completed_at: confirmedAt
      });
      await atomicWriteJson(draftsPath, drafts);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function handleExternalDaily(request = {}) {
    for (const field of ["workspacePath", "operationId", "dailyDraftId", "action"]) requireString(request[field], field);
    if (!["import", "save_copy"].includes(request.action)) {
      throw new WorklogError("INVALID_REQUEST", "action 必须是 import 或 save_copy", { field: "action" });
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const draftsPath = path.join(libraryPath, "daily-drafts.json");
      const operations = await readJson(operationsPath, []);
      const drafts = await readJson(draftsPath, []);
      const source = drafts.find((draft) => draft.daily_draft_id === request.dailyDraftId);
      if (!source) throw new WorklogError("DAILY_DRAFT_NOT_FOUND", "指定的日报版本不存在", { dailyDraftId: request.dailyDraftId });
      const sourcePath = path.join(libraryPath, source.markdown_path);
      const externalContent = await readFile(sourcePath, "utf8");
      const actualHash = hashText(externalContent);
      const fingerprint = operationFingerprint("handle_external_daily", workspaceId, request, { externalContentHash: actualHash });
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "handle_external_daily");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      if (actualHash === source.content_hash) {
        throw new WorklogError("NO_EXTERNAL_MODIFICATION", "日报 Markdown 内容没有发生外部变化", { dailyDraftId: source.daily_draft_id });
      }
      let result;
      if (request.action === "import") {
        const version = drafts.filter((draft) => draft.log_date === source.log_date)
          .reduce((maximum, draft) => Math.max(maximum, draft.version), 0) + 1;
        const relativePath = path.join("reports", "daily", source.log_date, `v${version}.md`);
        const markdownPath = path.join(libraryPath, relativePath);
        await atomicCreateText(markdownPath, externalContent);
        const createdAt = now().toISOString();
        const imported = {
          daily_draft_id: randomUUID(),
          log_date: source.log_date,
          version,
          status: "draft",
          markdown_path: relativePath,
          content_hash: actualHash,
          based_on_daily_draft_id: source.daily_draft_id,
          evidence_statement_ids: source.evidence_statement_ids ?? [],
          origin: "external_import",
          created_at: createdAt
        };
        drafts.push(imported);
        result = {
          action: request.action,
          dailyDraftId: imported.daily_draft_id,
          basedOnDailyDraftId: source.daily_draft_id,
          logDate: imported.log_date,
          version,
          status: imported.status,
          markdownPath,
          checksum: imported.content_hash,
          duplicate: false
        };
      } else {
        const relativePath = path.join("reports", "daily", source.log_date, "external-copies", `${source.daily_draft_id}-${randomUUID()}.md`);
        const copyPath = path.join(libraryPath, relativePath);
        await atomicCreateText(copyPath, externalContent);
        result = { action: request.action, dailyDraftId: source.daily_draft_id, copyPath, checksum: actualHash, duplicate: false };
      }
      operations.push({
        operation_id: request.operationId,
        type: "handle_external_daily",
        input_fingerprint: fingerprint,
        result,
        completed_at: now().toISOString()
      });
      await atomicWriteJson(draftsPath, drafts);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function prepareWeekly(request = {}) {
    for (const field of ["workspacePath", "operationId", "timezone", "strategyVersion"]) requireString(request[field], field);
    requireTimezone(request.timezone);
    const { weekStart, weekEnd, logDates } = resolveWeek(request.weekContainingDate);
    const skippedLogDates = request.skippedLogDates ?? [];
    if (!Array.isArray(skippedLogDates) || skippedLogDates.some((date) => !logDates.includes(date))) {
      throw new WorklogError("INVALID_REQUEST", "skippedLogDates 只能包含目标自然周内的日期", { field: "skippedLogDates" });
    }
    const uniqueSkippedLogDates = [...new Set(skippedLogDates)].sort();
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("prepare_weekly", workspaceId, request, {
      weekStart,
      weekEnd,
      skippedLogDates: uniqueSkippedLogDates,
      modelId: request.modelId ?? "unknown"
    });

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const generationsPath = path.join(libraryPath, "weekly-generations.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "prepare_weekly");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const drafts = await readJson(path.join(libraryPath, "daily-drafts.json"), []);
      const confirmedByDate = new Map(drafts
        .filter((draft) => draft.status === "confirmed" && logDates.includes(draft.log_date))
        .map((draft) => [draft.log_date, draft]));
      const missingLogDates = logDates.filter((date) => !confirmedByDate.has(date) && !uniqueSkippedLogDates.includes(date));
      if (missingLogDates.length > 0) {
        throw new WorklogError("MISSING_CONFIRMED_DAILIES", "目标自然周缺少当前已确认日报；请补齐或明确跳过", {
          weekStart,
          weekEnd,
          missingLogDates
        });
      }
      const inputs = [];
      for (const logDate of logDates) {
        const draft = confirmedByDate.get(logDate);
        if (!draft) continue;
        const markdownPath = path.join(libraryPath, draft.markdown_path);
        const content = await readFile(markdownPath, "utf8");
        const actualHash = hashText(content);
        if (actualHash !== draft.content_hash) {
          throw new WorklogError("EXTERNAL_MODIFICATION", "当前已确认日报 Markdown 已被外部修改；周报生成已停止", {
            dailyDraftId: draft.daily_draft_id,
            logDate,
            markdownPath,
            expectedChecksum: draft.content_hash,
            actualChecksum: actualHash
          });
        }
        inputs.push({
          logDate,
          dailyDraftId: draft.daily_draft_id,
          version: draft.version,
          checksum: draft.content_hash,
          content
        });
      }
      if (inputs.length === 0) {
        throw new WorklogError("NO_CONFIRMED_DAILIES", "目标自然周没有可用于生成周报的当前已确认日报", { weekStart, weekEnd });
      }
      const createdAt = now().toISOString();
      const generation = {
        generation_id: randomUUID(),
        type: "weekly",
        week_start: weekStart,
        week_end: weekEnd,
        timezone: request.timezone,
        input_daily_draft_ids: inputs.map((input) => input.dailyDraftId),
        input_hash: hash(inputs.map(({ dailyDraftId, checksum }) => ({ dailyDraftId, checksum }))),
        skipped_log_dates: uniqueSkippedLogDates,
        strategy_version: request.strategyVersion,
        model_id: request.modelId ?? "unknown",
        status: "ready",
        validation_results: [],
        created_at: createdAt,
        output_version: null
      };
      const generations = await readJson(generationsPath, []);
      generations.push(generation);
      const result = {
        workspaceId,
        generationId: generation.generation_id,
        weekStart,
        weekEnd,
        timezone: request.timezone,
        inputs,
        skippedLogDates: uniqueSkippedLogDates,
        inputHash: generation.input_hash,
        duplicate: false
      };
      operations.push({ operation_id: request.operationId, type: "prepare_weekly", input_fingerprint: fingerprint, result, completed_at: createdAt });
      await atomicWriteJson(generationsPath, generations);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function finalizeWeekly(request = {}) {
    for (const field of ["workspacePath", "operationId", "generationId"]) requireString(request[field], field);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("finalize_weekly", workspaceId, request);

    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const generationsPath = path.join(libraryPath, "weekly-generations.json");
      const reportsPath = path.join(libraryPath, "weekly-reports.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "finalize_weekly");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const generations = await readJson(generationsPath, []);
      const generation = generations.find((item) => item.generation_id === request.generationId);
      if (!generation) throw new WorklogError("GENERATION_NOT_FOUND", "指定的周报生成记录不存在", { generationId: request.generationId });
      if (generation.status !== "ready") {
        throw new WorklogError("GENERATION_INCOMPLETE", "周报生成记录不处于可成稿状态", { status: generation.status });
      }
      if (!request.draft || !Array.isArray(request.draft.sections)) {
        throw new WorklogError("INVALID_GENERATION_OUTPUT", "draft.sections 必须是数组");
      }
      const headings = request.draft.sections.map((section) => section.heading);
      if (headings.length !== WEEKLY_SECTION_HEADINGS.length || WEEKLY_SECTION_HEADINGS.some((heading, index) => headings[index] !== heading)) {
        throw new WorklogError("INVALID_GENERATION_OUTPUT", "周报必须按规定顺序包含五个栏目", { requiredHeadings: WEEKLY_SECTION_HEADINGS });
      }
      const allowedDraftIds = new Set(generation.input_daily_draft_ids);
      for (const section of request.draft.sections) {
        if (!Array.isArray(section.entries)) throw new WorklogError("INVALID_GENERATION_OUTPUT", "周报栏目 entries 必须是数组");
        for (const entry of section.entries) {
          requireGeneratedString(entry.text, "draft.sections[].entries[].text");
          if (!Array.isArray(entry.evidenceDailyDraftIds) || entry.evidenceDailyDraftIds.length === 0 || entry.evidenceDailyDraftIds.some((id) => !allowedDraftIds.has(id))) {
            throw new WorklogError("INVALID_GENERATION_OUTPUT", "周报每条陈述必须关联本次生成使用的日报成稿版本");
          }
        }
      }
      if (!Array.isArray(request.conflicts)) {
        throw new WorklogError("INVALID_GENERATION_OUTPUT", "conflicts 必须是数组；没有冲突时传空数组");
      }
      for (const conflict of request.conflicts) {
        requireGeneratedString(conflict.description, "conflicts[].description");
        if (conflict.userConfirmed !== true) {
          throw new WorklogError("GENERATION_BLOCKED", "跨日报冲突必须由用户明确确认后才能生成周报", { conflict: conflict.description });
        }
      }
      const reports = await readJson(reportsPath, []);
      const version = reports.filter((report) => report.week_start === generation.week_start)
        .reduce((maximum, report) => Math.max(maximum, report.version), 0) + 1;
      const markdown = renderWeeklyMarkdown(generation.week_start, generation.week_end, request.draft);
      const relativePath = path.join("reports", "weekly", generation.week_start, `v${version}.md`);
      const markdownPath = path.join(libraryPath, relativePath);
      await atomicCreateText(markdownPath, markdown);
      const createdAt = now().toISOString();
      const report = {
        weekly_report_id: randomUUID(),
        week_start: generation.week_start,
        week_end: generation.week_end,
        timezone: generation.timezone,
        version,
        status: "draft",
        markdown_path: relativePath,
        content_hash: hashText(markdown),
        generation_id: generation.generation_id,
        daily_draft_ids: generation.input_daily_draft_ids,
        skipped_log_dates: generation.skipped_log_dates,
        created_at: createdAt
      };
      reports.push(report);
      generation.status = "completed";
      generation.output_version = version;
      generation.output_checksum = report.content_hash;
      generation.completed_at = createdAt;
      generation.validation_results.push({ stage: "finalize", valid: true, checked_at: createdAt });
      const result = { ...publicWeeklyReport(report, libraryPath, markdown, false), duplicate: false };
      operations.push({ operation_id: request.operationId, type: "finalize_weekly", input_fingerprint: fingerprint, result, completed_at: createdAt });
      await atomicWriteJson(reportsPath, reports);
      await atomicWriteJson(generationsPath, generations);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function listWeeklyVersions(request = {}) {
    requireString(request.workspacePath, "workspacePath");
    const { weekStart, weekEnd } = resolveWeek(request.weekContainingDate);
    const { libraryPath } = await locateWorkspace(request.workspacePath);
    const reports = await readJson(path.join(libraryPath, "weekly-reports.json"), []);
    const hydrate = async (report) => {
      const content = await readFile(path.join(libraryPath, report.markdown_path), "utf8");
      return publicWeeklyReport(report, libraryPath, content, hashText(content) !== report.content_hash);
    };
    const versions = await Promise.all(reports.filter((report) => report.week_start === weekStart)
      .sort((left, right) => right.version - left.version).map(hydrate));
    const pendingReports = await Promise.all(reports.filter((report) => report.status === "draft")
      .sort((left, right) => right.created_at.localeCompare(left.created_at)).map(hydrate));
    return { weekStart, weekEnd, versions, pendingReports };
  }

  async function getReportPanel(request = {}) {
    requireString(request.workspacePath, "workspacePath");
    requireLogDate(request.logDate);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath);
    const [daily, weekly, storedWorkItems, dailyDrafts, weeklyReports] = await Promise.all([
      listDailyVersions({ workspacePath: request.workspacePath, logDate: request.logDate }),
      listWeeklyVersions({ workspacePath: request.workspacePath, weekContainingDate: request.logDate }),
      readJson(path.join(libraryPath, "work-items.json"), []),
      readJson(path.join(libraryPath, "daily-drafts.json"), []),
      readJson(path.join(libraryPath, "weekly-reports.json"), [])
    ]);
    const workItems = storedWorkItems
      .filter((item) => item.log_date === request.logDate)
      .map(publicWorkItem);
    const archive = [...new Set(dailyDrafts.map((draft) => draft.log_date))]
      .sort((left, right) => right.localeCompare(left));

    return {
      workspaceId,
      workspaceName: path.basename(path.resolve(request.workspacePath)),
      workspacePath: path.resolve(request.workspacePath),
      logDate: request.logDate,
      weekStart: weekly.weekStart,
      weekEnd: weekly.weekEnd,
      daily: { ...daily, workItems },
      weekly,
      archive,
      pendingWeeklyCount: weeklyReports.filter((report) => report.status === "draft").length
    };
  }

  async function editWeekly(request = {}) {
    for (const field of ["workspacePath", "operationId", "weeklyReportId", "markdown"]) requireString(request[field], field);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("edit_weekly", workspaceId, request);
    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const reportsPath = path.join(libraryPath, "weekly-reports.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "edit_weekly");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const reports = await readJson(reportsPath, []);
      const source = reports.find((report) => report.weekly_report_id === request.weeklyReportId);
      if (!source) throw new WorklogError("WEEKLY_REPORT_NOT_FOUND", "指定的周报版本不存在", { weeklyReportId: request.weeklyReportId });
      const sourcePath = path.join(libraryPath, source.markdown_path);
      const sourceContent = await readFile(sourcePath, "utf8");
      const actualHash = hashText(sourceContent);
      if (actualHash !== source.content_hash) {
        throw new WorklogError("EXTERNAL_MODIFICATION", "周报 Markdown 已被外部修改；编辑已停止", { weeklyReportId: source.weekly_report_id, markdownPath: sourcePath });
      }
      const version = reports.filter((report) => report.week_start === source.week_start)
        .reduce((maximum, report) => Math.max(maximum, report.version), 0) + 1;
      const relativePath = path.join("reports", "weekly", source.week_start, `v${version}.md`);
      const markdownPath = path.join(libraryPath, relativePath);
      await atomicCreateText(markdownPath, request.markdown);
      const createdAt = now().toISOString();
      const report = {
        ...source,
        weekly_report_id: randomUUID(),
        version,
        status: "draft",
        markdown_path: relativePath,
        content_hash: hashText(request.markdown),
        based_on_weekly_report_id: source.weekly_report_id,
        origin: "edit",
        created_at: createdAt
      };
      delete report.submitted_at;
      reports.push(report);
      const result = { ...publicWeeklyReport(report, libraryPath, request.markdown, false), duplicate: false };
      operations.push({ operation_id: request.operationId, type: "edit_weekly", input_fingerprint: fingerprint, result, completed_at: createdAt });
      await atomicWriteJson(reportsPath, reports);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function handleExternalWeekly(request = {}) {
    for (const field of ["workspacePath", "operationId", "weeklyReportId", "action"]) requireString(request[field], field);
    if (!["import", "save_copy"].includes(request.action)) {
      throw new WorklogError("INVALID_REQUEST", "action 必须是 import 或 save_copy", { field: "action" });
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const reportsPath = path.join(libraryPath, "weekly-reports.json");
      const operations = await readJson(operationsPath, []);
      const reports = await readJson(reportsPath, []);
      const source = reports.find((report) => report.weekly_report_id === request.weeklyReportId);
      if (!source) throw new WorklogError("WEEKLY_REPORT_NOT_FOUND", "指定的周报版本不存在", { weeklyReportId: request.weeklyReportId });
      const sourcePath = path.join(libraryPath, source.markdown_path);
      const externalContent = await readFile(sourcePath, "utf8");
      const actualHash = hashText(externalContent);
      const fingerprint = operationFingerprint("handle_external_weekly", workspaceId, request, { externalContentHash: actualHash });
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "handle_external_weekly");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      if (actualHash === source.content_hash) {
        throw new WorklogError("NO_EXTERNAL_MODIFICATION", "周报 Markdown 内容没有发生外部变化", { weeklyReportId: source.weekly_report_id });
      }
      let result;
      if (request.action === "import") {
        const version = reports.filter((report) => report.week_start === source.week_start)
          .reduce((maximum, report) => Math.max(maximum, report.version), 0) + 1;
        const relativePath = path.join("reports", "weekly", source.week_start, `v${version}.md`);
        const markdownPath = path.join(libraryPath, relativePath);
        await atomicCreateText(markdownPath, externalContent);
        const imported = {
          ...source,
          weekly_report_id: randomUUID(),
          version,
          status: "draft",
          markdown_path: relativePath,
          content_hash: actualHash,
          based_on_weekly_report_id: source.weekly_report_id,
          origin: "external_import",
          created_at: now().toISOString()
        };
        delete imported.submitted_at;
        reports.push(imported);
        result = { ...publicWeeklyReport(imported, libraryPath, externalContent, false), action: request.action, duplicate: false };
      } else {
        const relativePath = path.join("reports", "weekly", source.week_start, "external-copies", `${source.weekly_report_id}-${randomUUID()}.md`);
        const copyPath = path.join(libraryPath, relativePath);
        await atomicCreateText(copyPath, externalContent);
        result = { action: request.action, weeklyReportId: source.weekly_report_id, copyPath, checksum: actualHash, duplicate: false };
      }
      operations.push({ operation_id: request.operationId, type: "handle_external_weekly", input_fingerprint: fingerprint, result, completed_at: now().toISOString() });
      await atomicWriteJson(reportsPath, reports);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function submitWeekly(request = {}) {
    for (const field of ["workspacePath", "operationId", "weeklyReportId"]) requireString(request[field], field);
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("submit_weekly", workspaceId, request);
    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const reportsPath = path.join(libraryPath, "weekly-reports.json");
      const operations = await readJson(operationsPath, []);
      const prior = operations.find((operation) => operation.operation_id === request.operationId && operation.type === "submit_weekly");
      const duplicate = duplicateResult(prior, fingerprint, request.operationId);
      if (duplicate) return duplicate;
      const reports = await readJson(reportsPath, []);
      const target = reports.find((report) => report.weekly_report_id === request.weeklyReportId);
      if (!target) throw new WorklogError("WEEKLY_REPORT_NOT_FOUND", "指定的周报版本不存在", { weeklyReportId: request.weeklyReportId });
      if (target.status !== "draft") throw new WorklogError("INVALID_WEEKLY_STATUS", "只有待提交草稿可以提交", { status: target.status });
      const markdownPath = path.join(libraryPath, target.markdown_path);
      const content = await readFile(markdownPath, "utf8");
      if (hashText(content) !== target.content_hash) {
        throw new WorklogError("EXTERNAL_MODIFICATION", "周报 Markdown 已被外部修改；提交已停止", { weeklyReportId: target.weekly_report_id, markdownPath });
      }
      const submittedAt = now().toISOString();
      target.status = "submitted";
      target.submitted_at = submittedAt;
      const result = { ...publicWeeklyReport(target, libraryPath, content, false), duplicate: false };
      operations.push({ operation_id: request.operationId, type: "submit_weekly", input_fingerprint: fingerprint, result, completed_at: submittedAt });
      await atomicWriteJson(reportsPath, reports);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function cleanSnapshots(request = {}) {
    for (const field of ["workspacePath", "operationId"]) requireString(request[field], field);
    if (request.snapshotIds !== undefined && (!Array.isArray(request.snapshotIds) || request.snapshotIds.some((id) => typeof id !== "string"))) {
      throw new WorklogError("INVALID_REQUEST", "snapshotIds 必须是字符串数组", { field: "snapshotIds" });
    }
    const early = request.snapshotIds !== undefined;
    if (early && request.userConfirmed !== true) {
      throw new WorklogError("USER_CONFIRMATION_REQUIRED", "提前清理会永久删除来源正文，必须由用户明确知情确认");
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath, { write: true });
    const fingerprint = operationFingerprint("clean_snapshots", workspaceId, request);
    return withLibraryLock(libraryPath, lockTimeoutMs, async () => {
      const operationsPath = path.join(libraryPath, "operations.json");
      const snapshotsPath = path.join(libraryPath, "snapshots.json");
      const operations = await readJson(operationsPath, []);
      const duplicate = duplicateResult(
        operations.find((operation) => operation.operation_id === request.operationId && operation.type === "clean_snapshots"),
        fingerprint,
        request.operationId
      );
      if (duplicate) return duplicate;
      const [snapshots, sources, workItems, dailyDrafts, dailyGenerations, weeklyReports] = await Promise.all([
        readJson(snapshotsPath, []),
        readJson(path.join(libraryPath, "sources.json"), []),
        readJson(path.join(libraryPath, "work-items.json"), []),
        readJson(path.join(libraryPath, "daily-drafts.json"), []),
        readJson(path.join(libraryPath, "daily-generations.json"), []),
        readJson(path.join(libraryPath, "weekly-reports.json"), [])
      ]);
      const requestedIds = new Set(request.snapshotIds ?? []);
      const missingSnapshotIds = [...requestedIds].filter((id) => !snapshots.some((snapshot) => snapshot.snapshot_id === id));
      if (missingSnapshotIds.length > 0) {
        throw new WorklogError("SNAPSHOT_NOT_FOUND", "指定的纳入快照不存在", { missingSnapshotIds });
      }
      const generationByDraftId = new Map(dailyDrafts.map((draft) => [draft.daily_draft_id, draft.generation_id]));
      const snapshotsByGenerationId = new Map(dailyGenerations.map((generation) => [generation.generation_id, generation.input_snapshot_ids ?? []]));
      const protection = new Map();
      for (const report of weeklyReports) {
        const snapshotIds = new Set(report.daily_draft_ids.flatMap((draftId) => snapshotsByGenerationId.get(generationByDraftId.get(draftId)) ?? []));
        for (const snapshotId of snapshotIds) {
          const current = protection.get(snapshotId) ?? { pending: false, deleteAfter: null };
          if (report.status === "draft") current.pending = true;
          if (report.status === "submitted" && report.submitted_at) {
            const deleteAfter = new Date(new Date(report.submitted_at).getTime() + 7 * 24 * 60 * 60 * 1000);
            if (!current.deleteAfter || deleteAfter > current.deleteAfter) current.deleteAfter = deleteAfter;
          }
          protection.set(snapshotId, current);
        }
      }
      const cleanedAt = now();
      const deletedSnapshotIds = [];
      const scheduledSnapshotIds = [];
      const retainedSnapshotIds = [];
      for (const snapshot of snapshots) {
        if (snapshot.retention_status === "deleted") continue;
        const state = protection.get(snapshot.snapshot_id);
        const shouldDelete = early
          ? requestedIds.has(snapshot.snapshot_id)
          : state && !state.pending && state.deleteAfter && cleanedAt >= state.deleteAfter;
        if (shouldDelete) {
          const source = sources.find((item) => item.source_id === snapshot.source_id);
          snapshot.retention_status = "deleted";
          snapshot.deleted_at = cleanedAt.toISOString();
          snapshot.deletion_reason = early ? "user_confirmed_early_cleanup" : "retention_expired";
          snapshot.source_title = source?.title ?? null;
          snapshot.external_thread_id = source?.external_thread_id ?? null;
          snapshot.work_item_ids = workItems.filter((item) => Object.values(item.sections ?? {}).flat()
            .some((statement) => statement.snapshot_ids?.includes(snapshot.snapshot_id)))
            .map((item) => item.work_item_id);
          delete snapshot.content;
          delete snapshot.cursor;
          delete snapshot.incremental_range;
          deletedSnapshotIds.push(snapshot.snapshot_id);
        } else if (state?.deleteAfter && !state.pending) {
          snapshot.retention_status = "scheduled_for_deletion";
          snapshot.delete_after = state.deleteAfter.toISOString();
          scheduledSnapshotIds.push(snapshot.snapshot_id);
        } else {
          snapshot.retention_status = "retained";
          delete snapshot.delete_after;
          retainedSnapshotIds.push(snapshot.snapshot_id);
        }
      }
      const result = { deletedSnapshotIds, scheduledSnapshotIds, retainedSnapshotIds, duplicate: false };
      operations.push({ operation_id: request.operationId, type: "clean_snapshots", input_fingerprint: fingerprint, result, completed_at: cleanedAt.toISOString() });
      await atomicWriteJson(snapshotsPath, snapshots);
      await atomicWriteJson(operationsPath, operations);
      return result;
    });
  }

  async function diagnoseLibrary(request = {}) {
    requireString(request.workspacePath, "workspacePath");
    const { workspaceId, libraryPath, manifest, failures } = await locateWorkspace(request.workspacePath);
    return {
      workspaceId,
      libraryPath,
      schemaVersion: manifest.schema_version,
      readOnly: manifest.read_only === true || failures.length > 0,
      failures,
      ...(manifest.read_only_reason ? { readOnlyReason: manifest.read_only_reason } : {})
    };
  }

  async function exportLibrary(request = {}) {
    requireString(request.workspacePath, "workspacePath");
    if (request.includeSensitive === true && request.userConfirmed !== true) {
      throw new WorklogError("USER_CONFIRMATION_REQUIRED", "导出来源快照或报告正文必须由用户明确确认");
    }
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath);
    const [sources, snapshots, workItems, dailyDrafts, weeklyReports] = await Promise.all([
      readJson(path.join(libraryPath, "sources.json"), []),
      readJson(path.join(libraryPath, "snapshots.json"), []),
      readJson(path.join(libraryPath, "work-items.json"), []),
      readJson(path.join(libraryPath, "daily-drafts.json"), []),
      readJson(path.join(libraryPath, "weekly-reports.json"), [])
    ]);
    const sourceRecords = Array.isArray(sources) ? sources : [];
    const snapshotRecords = Array.isArray(snapshots) ? snapshots : [];
    const workItemRecords = Array.isArray(workItems) ? workItems : [];
    const dailyDraftRecords = Array.isArray(dailyDrafts) ? dailyDrafts : [];
    const weeklyReportRecords = Array.isArray(weeklyReports) ? weeklyReports : [];
    const result = {
      workspaceId,
      sources: sourceRecords.map(({ cursor: _cursor, ...source }) => source),
      snapshots: snapshotRecords.map(({ content: _content, cursor: _cursor, incremental_range: _range, ...snapshot }) => snapshot),
      workItemCount: workItemRecords.length,
      dailyDrafts: dailyDraftRecords.map(({ markdown_path: _path, content_hash: _hash, ...draft }) => draft),
      weeklyReports: weeklyReportRecords.map(({ markdown_path: _path, content_hash: _hash, ...report }) => report),
      sensitiveContentIncluded: request.includeSensitive === true
    };
    if (request.includeSensitive === true) {
      result.snapshots = snapshotRecords;
      result.dailyDrafts = await Promise.all(dailyDraftRecords.map(async (draft) => ({
        ...draft,
        content: await readFile(path.join(libraryPath, draft.markdown_path), "utf8")
      })));
      result.weeklyReports = await Promise.all(weeklyReportRecords.map(async (report) => ({
        ...report,
        content: await readFile(path.join(libraryPath, report.markdown_path), "utf8")
      })));
    }
    return result;
  }

  return {
    initializeWorkspace,
    includeSession,
    prepareDaily,
    saveDailyBatch,
    finalizeDaily,
    listDailyVersions,
    editDaily,
    confirmDaily,
    handleExternalDaily,
    prepareWeekly,
    finalizeWeekly,
    listWeeklyVersions,
    getReportPanel,
    editWeekly,
    handleExternalWeekly,
    submitWeekly,
    cleanSnapshots,
    diagnoseLibrary,
    exportLibrary,
    locateWorkspace
  };
}

export { WorklogError } from "./errors.js";
