# Codex 工作日志助手

当前版本实现工作区日志库初始化、源会话纳入持久化闭环，以及 `$worklog-add` 当前会话纳入入口。运行时仅依赖 Node.js 20 或更高版本。

## `$worklog-add` 技能

在希望记录的当前 Codex 会话中显式调用 `$worklog-add`，或直接表达“把当前工作纳入今日日报”。技能只使用当前会话可见内容提炼结构化工作事实，不读取任意历史会话、不要求线程 ID 或逐段复制对话。

目标日志日默认为用户本地当天；可以在请求中明确指定 `logDate` 和 `timezone`。再次纳入同一源会话时传回上次结果中的 `sourceSessionId` 并提供新的增量游标；需要从头纳入时设置 `mode` 为 `full`。歧义时技能先给出简短预览并等待确认，成功、重复、锁超时或归属冲突都会返回可操作反馈。

## MCP 服务

将下列命令注册为本地 stdio MCP 服务：

```sh
node /absolute/path/to/JournalEditor/src/mcp.js
```

服务提供两个工具：

- `worklog_initialize`：初始化或定位工作区日志库。
- `worklog_include`：以结构化请求保存源会话纳入快照。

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

默认日志库位于工作区的 `.codex-logs/`，工作区配置位于 `.codex-worklog.json`。初始化后应按项目需要手动把这两个本地路径加入忽略规则。

## 验证

```sh
npm test
```
