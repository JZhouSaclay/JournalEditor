# Codex 工作日志助手

当前版本实现工作区日志库初始化、源会话纳入持久化、结构化日报明细，以及日报 Markdown 的生成、审核、编辑、确认和外部修改保护，并提供 `$worklog-add` 和 `$worklog-daily` 两个技能入口。运行时仅依赖 Node.js 20 或更高版本。

## `$worklog-add` 技能

在希望记录的当前 Codex 会话中显式调用 `$worklog-add`，或直接表达“把当前工作纳入今日日报”。技能只使用当前会话可见内容提炼结构化工作事实，不读取任意历史会话、不要求线程 ID 或逐段复制对话。

目标日志日默认为用户本地当天；可以在请求中明确指定 `logDate` 和 `timezone`。再次纳入同一源会话时传回上次结果中的 `sourceSessionId` 并提供新的增量游标；需要从头纳入时设置 `mode` 为 `full`。歧义时技能先给出简短预览并等待确认，成功、重复、锁超时或归属冲突都会返回可操作反馈。

## `$worklog-daily` 技能

调用 `$worklog-daily` 生成指定日志日的日报；未指定日期时使用用户本地当天。技能通过当前 Codex 模型分批处理纳入快照，一个来源可以拆成多个工作事项，多个来源也可以按同一事项合并。

日报明细中的事实关联纳入快照；推断保留依据、置信度和用户确认状态。未解决冲突、未完成批次或成稿引用的未确认推断会阻止成稿。失败批次可以单独重试，也可以在用户明确确认后排除并记录原因。每次成功生成都会创建新的不可变 Markdown 版本，旧版本不会覆盖。

生成后可以查看指定日志日的完整版本历史。人工编辑和重新生成都会创建新草稿；用户明确确认一个版本后，它成为该日志日唯一的当前成稿，原当前成稿变为已取代。外部编辑器改动 Markdown 后，后续编辑或确认会因哈希不一致而停止；用户可以把磁盘内容导入为新草稿，或另存为独立副本。

## MCP 服务

将下列命令注册为本地 stdio MCP 服务：

```sh
node /absolute/path/to/JournalEditor/src/mcp.js
```

服务提供九个工具：

- `worklog_initialize`：初始化或定位工作区日志库。
- `worklog_include`：以结构化请求保存源会话纳入快照。
- `worklog_daily_prepare`：按纳入快照准备下一个日报生成批次。
- `worklog_daily_save_batch`：校验并保存批次提取出的结构化工作事项。
- `worklog_daily_finalize`：通过门禁后保存新的日报 Markdown 草稿版本。
- `worklog_daily_list_versions`：读取日报版本历史、正文、状态和外部修改状态。
- `worklog_daily_edit`：从既有版本和完整正文创建新的编辑草稿。
- `worklog_daily_confirm`：确认当前成稿，并取代该日志日之前的当前版本。
- `worklog_daily_handle_external`：把外部修改导入为新草稿或另存副本。

## 本地降级入口

初始化当前工作区：

```sh
node src/cli.js initialize --workspace /path/to/workspace
```

从 JSON 文件纳入内容：

```sh
node src/cli.js include --input inclusion.json
```

`worklog_include` 和 `include` 接受同一请求：

```json
{
  "workspacePath": "/path/to/workspace",
  "operationId": "stable-operation-id",
  "mode": "incremental",
  "logDate": "2026-08-13",
  "timezone": "Asia/Shanghai",
  "sourceSession": {
    "title": "会话展示标题"
  },
  "content": [
    {
      "kind": "fact",
      "text": "已完成的工作事实"
    }
  ],
  "cursor": {
    "from": null,
    "to": "turn-18"
  }
}
```

首次纳入返回稳定的 `sourceSessionId`。后续增量纳入应把它作为 `sourceSession.sourceId` 传回；展示标题和可选外部线程 ID 不参与本地身份判断。

日报生成的三个本地命令与 MCP 工具接受相同的 JSON 请求：

```sh
node src/cli.js daily-prepare --input prepare.json
node src/cli.js daily-save-batch --input batch.json
node src/cli.js daily-finalize --input draft.json
node src/cli.js daily-list-versions --input history.json
node src/cli.js daily-edit --input edit.json
node src/cli.js daily-confirm --input confirm.json
node src/cli.js daily-handle-external --input external.json
```

准备结果返回 `generationId` 和首个批次。每次保存批次后只处理返回的 `nextBatch`；状态变为 `ready` 后才能提交成稿。成功结果返回版本号、Markdown 路径和校验和。

审核、编辑、确认和外部修改处理命令与同名 MCP 工具使用相同的 JSON 请求。所有改变状态的请求都需要稳定 `operationId`。外部修改处理的 `action` 为 `import` 或 `save_copy`。

默认日志库位于工作区的 `.codex-logs/`，工作区配置位于 `.codex-worklog.json`。初始化后应按项目需要手动把这两个本地路径加入忽略规则。

## 验证

```sh
npm test
```
