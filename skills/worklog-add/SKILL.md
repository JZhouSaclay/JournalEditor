---
name: worklog-add
description: Capture explicit work facts from the current Codex session into the local work log when the user invokes `$worklog-add` or asks to include the current work in today's log. Supports a local date/timezone, incremental or full inclusion, concise ambiguity previews, duplicate reporting, and actionable persistence errors.
---

# Capture Current Work

Use this skill only for the current Codex session (当前会话). The current session is the sole source: derive a compact record from work visible in this conversation and the files or commands it directly involved.

## Workflow

1. Identify the target log day. Default to the user's local date and timezone. Use an explicitly supplied `logDate` or `timezone` when present; never infer a different day from repository timestamps.
2. Extract only work facts supported by the current session. Split unrelated themes into separate content entries. Use `kind: "fact"` for observable work and `kind: "inference"` only when the user explicitly wants an interpretation; do not present an inference as a fact.
3. Build a stable `operationId` for this requested capture. Reusing the same operation ID is safe only when the complete request is unchanged. For a later capture of the same source, reuse the returned `sourceSessionId` and provide the new cursor.
4. Ask for confirmation with a short preview when the source, target day, or extracted facts are materially ambiguous. Keep the preview to the proposed work content, result, risks, and next step. After confirmation, continue with the exact structured request.
5. Call `worklog_initialize` with the current workspace path before the first capture, or when the local work log has not been initialized. Use the returned workspace identity; report ownership or missing-library errors without creating a replacement log.
6. Call `worklog_include` with the request below. The default `mode` is `incremental`; set `mode: "full"` only when the user explicitly requests a complete re-inclusion.

```json
{
  "workspacePath": "<current workspace path>",
  "operationId": "<stable operation id>",
  "mode": "incremental",
  "logDate": "YYYY-MM-DD",
  "timezone": "<IANA timezone>",
  "sourceSession": {
    "sourceId": "<previous sourceSessionId when continuing>",
    "externalThreadId": "<optional user-provided id>",
    "title": "<short display title>"
  },
  "content": [
    {
      "kind": "fact",
      "text": "<one observable work fact>"
    }
  ],
  "cursor": {
    "from": "<previous cursor or null>",
    "to": "<current capture cursor or null>"
  }
}
```

Do not add a guessed thread ID. `externalThreadId` is optional and is not required for identity or persistence. Do not read or enumerate arbitrary historical Codex sessions (不读取任意历史会话), and do not ask the user to copy conversation segments.

## Feedback

Report the structured result in plain language:

- New capture: give the log date, number of captured content entries, and the returned `sourceSessionId` and `snapshotId` so a later incremental capture can continue.
- Duplicate (重复纳入): say that the request was already included and identify the existing snapshot; do not imply that new content was written.
- Ambiguity: show the short preview and the one missing choice needed to continue.
- `LOCK_TIMEOUT` (锁超时): ask the user to retry after the other local write finishes.
- `WORKSPACE_OWNERSHIP_CONFLICT` or `LIBRARY_NOT_FOUND`: explain that the configured work log was not changed and ask the user to relocate or explicitly initialize it.
- Other validation or MCP failures: quote the actionable message, identify the field or operation when provided, and leave the work log unchanged.

The skill succeeds only when the MCP result confirms persistence. A natural-language summary without a successful tool result is not a capture.
