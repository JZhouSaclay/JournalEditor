#!/usr/bin/env node
import readline from "node:readline";

import { createWorklogService, WorklogError } from "./service.js";

const service = createWorklogService();

const tools = [
  {
    name: "worklog_initialize",
    description: "初始化当前工作区的日志库，或定位已经配置的日志库。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string", description: "工作区绝对或相对路径" },
        libraryPath: { type: "string", description: "可选的日志库路径，默认 .codex-logs" }
      },
      required: ["workspacePath"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_include",
    description: "把当前源会话的结构化内容作为纳入快照保存到指定日志日。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        mode: { type: "string", enum: ["incremental", "full"], default: "incremental" },
        logDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        timezone: { type: "string" },
        sourceSession: {
          type: "object",
          properties: {
            sourceId: { type: "string" },
            externalThreadId: { type: "string" },
            title: { type: "string" }
          },
          additionalProperties: false
        },
        content: { type: "array", minItems: 1, items: { type: "object" } },
        cursor: { type: ["object", "null"] }
      },
      required: ["workspacePath", "operationId", "logDate", "timezone", "sourceSession", "content"],
      additionalProperties: false
    }
  }
];

function response(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function errorResponse(id, code, message, data) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } })}\n`);
}

async function callTool(name, args) {
  if (name === "worklog_initialize") return service.initializeWorkspace(args);
  if (name === "worklog_include") return service.includeSession(args);
  throw new WorklogError("TOOL_NOT_FOUND", `未知工具：${name}`);
}

async function handle(message) {
  if (message.method === "notifications/initialized") return;
  if (message.method === "initialize") {
    response(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "codex-worklog", version: "0.1.0" }
    });
    return;
  }
  if (message.method === "tools/list") {
    response(message.id, { tools });
    return;
  }
  if (message.method === "tools/call") {
    try {
      const result = await callTool(message.params?.name, message.params?.arguments ?? {});
      response(message.id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false
      });
    } catch (error) {
      const data = error instanceof WorklogError
        ? { code: error.code, message: error.message, details: error.details }
        : { code: "INTERNAL_ERROR", message: error.message };
      response(message.id, {
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: data,
        isError: true
      });
    }
    return;
  }
  errorResponse(message.id ?? null, -32601, `Method not found: ${message.method}`);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  try {
    await handle(JSON.parse(line));
  } catch (error) {
    errorResponse(null, -32700, "Parse error", { message: error.message });
  }
}
