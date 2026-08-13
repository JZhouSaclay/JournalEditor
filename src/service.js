import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat
} from "node:fs/promises";
import path from "node:path";

import { WorklogError } from "./errors.js";

const CONFIG_FILE = ".codex-worklog.json";
const DEFAULT_LIBRARY = ".codex-logs";
const SCHEMA_VERSION = 1;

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

function resolveLibraryPath(workspacePath, configuredPath = DEFAULT_LIBRARY) {
  return path.resolve(workspacePath, configuredPath);
}

export function createWorklogService({ lockTimeoutMs = 1000, now = () => new Date() } = {}) {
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
      const manifest = await readJson(path.join(libraryPath, "manifest.json"));
      if (manifest.workspace_id !== existingConfig.workspace_id) {
        throw new WorklogError("WORKSPACE_OWNERSHIP_CONFLICT", "工作区配置与日志库归属不一致", {
          expectedWorkspaceId: existingConfig.workspace_id,
          actualWorkspaceId: manifest.workspace_id,
          libraryPath
        });
      }
      return { workspaceId: manifest.workspace_id, libraryPath, created: false };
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
      await atomicWriteJson(configPath, { workspace_id: workspaceId, library_path: configuredLibraryPath });
      return { workspaceId, libraryPath, created: true };
    });
  }

  async function locateWorkspace(workspacePath) {
    requireString(workspacePath, "workspacePath");
    const absoluteWorkspacePath = path.resolve(workspacePath);
    const config = await readJson(path.join(absoluteWorkspacePath, CONFIG_FILE), null);
    if (!config) throw new WorklogError("WORKSPACE_NOT_INITIALIZED", "当前工作区尚未初始化日志库");
    const libraryPath = resolveLibraryPath(absoluteWorkspacePath, config.library_path);
    const manifest = await readJson(path.join(libraryPath, "manifest.json"), null);
    if (!manifest) throw new WorklogError("LIBRARY_NOT_FOUND", `配置指向的日志库不存在：${libraryPath}`, { libraryPath });
    if (manifest.workspace_id !== config.workspace_id) {
      throw new WorklogError("WORKSPACE_OWNERSHIP_CONFLICT", "工作区配置与日志库归属不一致", { libraryPath });
    }
    return { workspaceId: config.workspace_id, libraryPath };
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
    const { workspaceId, libraryPath } = await locateWorkspace(request.workspacePath);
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

  return { initializeWorkspace, includeSession, locateWorkspace };
}

export { WorklogError } from "./errors.js";
