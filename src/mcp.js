#!/usr/bin/env node
import readline from "node:readline";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createWorklogService, WorklogError } from "./service.js";

const service = createWorklogService();
const PANEL_URI = "ui://worklog/report-panel.html";
const PANEL_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../prototype/report-editing-experience.html");

const statementSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["fact", "inference"] },
    text: { type: "string", minLength: 1 },
    snapshotIds: { type: "array", minItems: 1, items: { type: "string" } },
    basis: { type: "string", minLength: 1 },
    confidence: { type: "string", enum: ["low", "medium", "high"] },
    userConfirmed: { type: "boolean" }
  },
  required: ["kind", "text"],
  additionalProperties: false
};

const statementListSchema = {
  type: "array",
  items: statementSchema
};

const draftSchema = {
  type: "object",
  properties: {
    sections: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          heading: { type: "string", minLength: 1 },
          entries: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                text: { type: "string", minLength: 1 },
                evidenceStatementIds: { type: "array", minItems: 1, items: { type: "string" } }
              },
              required: ["text", "evidenceStatementIds"],
              additionalProperties: false
            }
          }
        },
        required: ["heading", "entries"],
        additionalProperties: false
      }
    }
  },
  required: ["sections"],
  additionalProperties: false
};

const weeklyDraftSchema = {
  type: "object",
  properties: {
    sections: {
      type: "array",
      minItems: 5,
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          heading: { type: "string", enum: ["本周完成", "关键进展", "问题与风险", "下周计划", "个人思考与方法沉淀"] },
          entries: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string", minLength: 1 },
                evidenceDailyDraftIds: { type: "array", minItems: 1, items: { type: "string" } }
              },
              required: ["text", "evidenceDailyDraftIds"],
              additionalProperties: false
            }
          }
        },
        required: ["heading", "entries"],
        additionalProperties: false
      }
    }
  },
  required: ["sections"],
  additionalProperties: false
};

const tools = [
  {
    name: "worklog_open_report_panel",
    title: "打开工作日志报告面板",
    description: "读取指定日志日及其自然周的报告状态，并在宿主支持 MCP Apps 时打开审核面板。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        logDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }
      },
      required: ["workspacePath", "logDate"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: PANEL_URI },
      "openai/outputTemplate": PANEL_URI,
      "openai/widgetAccessible": true,
      "openai/toolInvocation/invoking": "正在读取工作日志…",
      "openai/toolInvocation/invoked": "工作日志面板已就绪"
    }
  },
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
  },
  {
    name: "worklog_daily_prepare",
    description: "读取指定日志日的纳入快照，并返回下一个待提取的日报生成批次。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        logDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        strategyVersion: { type: "string" },
        modelId: { type: "string", default: "unknown" },
        maxSnapshotsPerBatch: { type: "integer", minimum: 1, default: 8 }
      },
      required: ["workspacePath", "operationId", "logDate", "strategyVersion"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_save_batch",
    description: "校验并保存一个日报生成批次提取出的结构化工作事项。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        generationId: { type: "string" },
        batchId: { type: "string" },
        workItems: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              mergeKey: { type: "string", minLength: 1 },
              correctsWorkItemId: { type: "string", minLength: 1 },
              content: statementListSchema,
              results: statementListSchema,
              thoughts: statementListSchema,
              risks: statementListSchema,
              nextSteps: statementListSchema
            },
            required: ["mergeKey"],
            additionalProperties: false
          }
        },
        conflicts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string", minLength: 1 },
              resolved: { type: "boolean" }
            },
            required: ["description", "resolved"],
            additionalProperties: false
          }
        },
        failure: {
          type: "object",
          properties: {
            code: { type: "string", minLength: 1 },
            message: { type: "string", minLength: 1 }
          },
          required: ["code", "message"],
          additionalProperties: false
        },
        exclude: {
          type: "object",
          properties: {
            userConfirmed: { const: true },
            reason: { type: "string", minLength: 1 }
          },
          required: ["userConfirmed", "reason"],
          additionalProperties: false
        }
      },
      required: ["workspacePath", "operationId", "generationId", "batchId"],
      oneOf: [
        { required: ["workItems"] },
        { required: ["failure"] },
        { required: ["exclude"] }
      ],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_finalize",
    description: "在生成门禁通过后保存一个新的不可变日报 Markdown 草稿版本。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        generationId: { type: "string" },
        draft: draftSchema
      },
      required: ["workspacePath", "operationId", "generationId", "draft"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_list_versions",
    description: "列出指定日志日的日报版本、状态、正文和外部修改状态。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        logDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }
      },
      required: ["workspacePath", "logDate"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_edit",
    description: "从既有日报版本和新 Markdown 正文创建不可变的新草稿。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        dailyDraftId: { type: "string" },
        markdown: { type: "string", minLength: 1 }
      },
      required: ["workspacePath", "operationId", "dailyDraftId", "markdown"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_confirm",
    description: "确认一个未被取代的日报版本，并取代同日志日原有的当前成稿。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        dailyDraftId: { type: "string" }
      },
      required: ["workspacePath", "operationId", "dailyDraftId"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_daily_handle_external",
    description: "把外部修改导入为新草稿，或另存为不受管的 Markdown 副本。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        dailyDraftId: { type: "string" },
        action: { type: "string", enum: ["import", "save_copy"] }
      },
      required: ["workspacePath", "operationId", "dailyDraftId", "action"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_prepare",
    description: "按本地时区定位周一至周日，并读取本周当前已确认日报成稿。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        weekContainingDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        timezone: { type: "string" },
        strategyVersion: { type: "string" },
        modelId: { type: "string", default: "unknown" },
        skippedLogDates: { type: "array", items: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } }
      },
      required: ["workspacePath", "operationId", "weekContainingDate", "timezone", "strategyVersion"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_finalize",
    description: "校验冲突和五个固定栏目，并保存新的不可变周报草稿。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        generationId: { type: "string" },
        draft: weeklyDraftSchema,
        conflicts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string", minLength: 1 },
              userConfirmed: { const: true }
            },
            required: ["description", "userConfirmed"],
            additionalProperties: false
          }
        }
      },
      required: ["workspacePath", "operationId", "generationId", "draft", "conflicts"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_list_versions",
    description: "列出目标周版本，并持续返回所有尚未提交的周报。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        weekContainingDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }
      },
      required: ["workspacePath", "weekContainingDate"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_edit",
    description: "从任意周报版本创建新的待提交草稿，不覆盖已提交版本。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        weeklyReportId: { type: "string" },
        markdown: { type: "string", minLength: 1 }
      },
      required: ["workspacePath", "operationId", "weeklyReportId", "markdown"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_submit",
    description: "在用户明确触发后提交并锁定一个周报草稿版本。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        weeklyReportId: { type: "string" }
      },
      required: ["workspacePath", "operationId", "weeklyReportId"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_weekly_handle_external",
    description: "把外部修改的周报 Markdown 导入为新草稿，或另存为不受管的副本。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        weeklyReportId: { type: "string" },
        action: { type: "string", enum: ["import", "save_copy"] }
      },
      required: ["workspacePath", "operationId", "weeklyReportId", "action"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_snapshots_clean",
    description: "执行到期快照清理，或在用户明确确认后提前清理指定快照。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        operationId: { type: "string" },
        snapshotIds: { type: "array", items: { type: "string" } },
        userConfirmed: { type: "boolean" }
      },
      required: ["workspacePath", "operationId"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_library_diagnose",
    description: "检查日志库格式、归属和一致性状态；安全只读状态下仍可调用。",
    inputSchema: {
      type: "object",
      properties: { workspacePath: { type: "string" } },
      required: ["workspacePath"],
      additionalProperties: false
    }
  },
  {
    name: "worklog_library_export",
    description: "默认导出不含来源正文和报告正文的隐私安全元数据。",
    inputSchema: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        includeSensitive: { type: "boolean", default: false },
        userConfirmed: { type: "boolean" }
      },
      required: ["workspacePath"],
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
  if (name === "worklog_open_report_panel") return service.getReportPanel(args);
  if (name === "worklog_initialize") return service.initializeWorkspace(args);
  if (name === "worklog_include") return service.includeSession(args);
  if (name === "worklog_daily_prepare") return service.prepareDaily(args);
  if (name === "worklog_daily_save_batch") return service.saveDailyBatch(args);
  if (name === "worklog_daily_finalize") return service.finalizeDaily(args);
  if (name === "worklog_daily_list_versions") return service.listDailyVersions(args);
  if (name === "worklog_daily_edit") return service.editDaily(args);
  if (name === "worklog_daily_confirm") return service.confirmDaily(args);
  if (name === "worklog_daily_handle_external") return service.handleExternalDaily(args);
  if (name === "worklog_weekly_prepare") return service.prepareWeekly(args);
  if (name === "worklog_weekly_finalize") return service.finalizeWeekly(args);
  if (name === "worklog_weekly_list_versions") return service.listWeeklyVersions(args);
  if (name === "worklog_weekly_edit") return service.editWeekly(args);
  if (name === "worklog_weekly_submit") return service.submitWeekly(args);
  if (name === "worklog_weekly_handle_external") return service.handleExternalWeekly(args);
  if (name === "worklog_snapshots_clean") return service.cleanSnapshots(args);
  if (name === "worklog_library_diagnose") return service.diagnoseLibrary(args);
  if (name === "worklog_library_export") return service.exportLibrary(args);
  throw new WorklogError("TOOL_NOT_FOUND", `未知工具：${name}`);
}

async function handle(message) {
  if (message.method === "notifications/initialized") return;
  if (message.method === "initialize") {
    response(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
      serverInfo: { name: "codex-worklog", version: "0.1.0" }
    });
    return;
  }
  if (message.method === "tools/list") {
    response(message.id, { tools });
    return;
  }
  if (message.method === "resources/list") {
    response(message.id, { resources: [{ uri: PANEL_URI, name: "工作日志报告面板", mimeType: "text/html;profile=mcp-app" }] });
    return;
  }
  if (message.method === "resources/read") {
    if (message.params?.uri !== PANEL_URI) {
      errorResponse(message.id, -32002, `Resource not found: ${message.params?.uri}`);
      return;
    }
    response(message.id, {
      contents: [{
        uri: PANEL_URI,
        mimeType: "text/html;profile=mcp-app",
        text: await readFile(PANEL_PATH, "utf8"),
        _meta: {
          ui: { prefersBorder: false },
          "openai/widgetDescription": "用于审核、编辑、确认日报和提交周报的本地工作日志面板。",
          "openai/widgetPrefersBorder": false
        }
      }]
    });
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
