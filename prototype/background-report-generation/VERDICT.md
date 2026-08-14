# Preliminary verdict

Use one ephemeral `codex exec --json` child process per daily or weekly generation in v1.

Why:

- Official Codex guidance positions `codex exec` for scripts, pipelines, summaries, explicit permissions, JSONL streaming, and schema-constrained output.
- It generated both report shapes through the machine's existing Codex authentication without a separate credential and without persisting a visible task.
- Its process lifetime matches one generation record: spawn, stream, validate, finish, and reap. Cancellation is process termination.
- `codex app-server` also passed every probe and provides a cleaner `turn/interrupt` plus richer events, but it adds a connection/thread/turn lifecycle and the installed CLI still describes the command as experimental. Its official guidance targets deep client integrations with conversations, approvals, and history.

Proposed v1 lifecycle:

1. Admit at most one generation at a time per personal log library; reject a concurrent request explicitly.
2. Spawn `codex exec --ephemeral --json --sandbox read-only` with approval policy `never` and a daily or weekly output schema.
3. Pass only the selected, versioned report inputs in the prompt. Do not grant repository write access or require tool use.
4. Parse JSONL into coarse progress and retain the child-process handle for cancellation.
5. On success, parse the final message and validate it again in the local service before creating a draft and generation record.
6. On cancellation, process failure, authentication failure, or schema failure, create no draft; retain inputs and record a retryable terminal generation state.
7. Reconsider stdio app-server only when v1 actually needs interactive approvals, multi-turn continuity, or event fidelity that `codex exec` cannot provide.

This remains a HITL prototype verdict until the lifecycle demo is reviewed.
