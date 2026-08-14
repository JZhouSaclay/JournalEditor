# PROTOTYPE: background report generation

This throwaway prototype answers whether Journal Editor can generate schema-valid daily and weekly reports through the user's existing Codex login without creating a visible Codex task, and whether v1 should use `codex exec` or `codex app-server`.

Run the empirical probes:

```bash
node prototype/background-report-generation/run.mjs
```

Open `lifecycle.html` directly to exercise the proposed product lifecycle. A sanitized result summary is committed as `results/observations.json`; rerunning the probe also writes local raw event logs under `results/`, which contain synthetic prompts and outputs but no credentials.

The probe pins every generation to an ephemeral thread, read-only sandbox, and `never` approval policy. It passes source facts in the prompt and requires output matching the daily or weekly JSON Schema.

See `VERDICT.md` for the preliminary interface and lifecycle decision. It remains preliminary until a human has exercised the HITL lifecycle demo.
