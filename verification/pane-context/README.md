# Isolated pane-context experiment (not deployed)

Stage a COPY of the installed experimental history code, with fresh synthetic
private state and conversations A/B in the same existing synthetic project:

```
node verification/pane-context/stage.mjs "$HOME/.gemini/config/plugins/agent-team-global" --project /absolute/canonical/existing-synthetic-project
node --test tests/pane-context.test.mjs
```

Only a newly allocated `${TMPDIR:-/tmp}/pane-context-*` tree is written. The installer
creates a temporary HOME, keys, ledger, hooks (including SessionStart) and MCP
configuration; only installed `plugin/` and `backend/` code is copied over it.
`--project` requires an explicit canonical existing Git root. It is the sole
allowlisted root for both conversation identities, and is not modified. Without
this option, one fresh synthetic Git root is created inside the staging tree.
No live private configuration, receipt, keys, credentials or jobs are copied.
Symlink/special-file sources and changed instrumentation anchors fail closed.
The retained installer receipt describes the original temporary install, NOT the
instrumented tree: do not use this package as an update/deployment artifact.
The generated Codex executable always exits 97: no Codex turns are supported.

Parent must review the printed staging path and decide how/if to open it in
Desktop with this temporary HOME. Do not install over the real plugin. This
script does not launch Desktop, change host configuration, or deploy anything.
Delete only the exact printed temporary root after all staged processes stop.

## What is collected

Local pane text only, last 16 events, at most 24 rows each, depth 5, first 64 own
properties per object, 256 properties total per observation, cycle guarded.
Only fixed names conversationId/sessionId/paneId/viewId/
workspaceId/threadId/_meta/hostContext are displayed; arbitrary dynamic names
are replaced by `extension` path segments, including array positions. Terminal
aliases normalize snake_case/kebab-case and namespaced suffixes to fixed names.
Arbitrary containers are traversed within the bounds; missing rows mean not
observed within those limits, never proof of absence. Only ID candidate string values
(1–4096 characters) become 24-hex SHA-256 tags salted per stage. No raw values,
paths, prompts, credentials, request IDs, errors or arbitrary keys are displayed.
Tags are equality diagnostics, not anonymization against a same-user attacker.
No console/file telemetry, diagnostic server/tool, persistence, host requests,
history lookups, or model calls are added.

Sources: tools/call.params._meta (neutral manual-result metadata extension too),
ui/initialize.result.hostContext, ui/notifications/host-context-changed.params,
and tool-input/result _meta. Server request/baseline extensions are read only
from tool-result, never tool-input, initialize or context notifications. Even
result telemetry is not authority or cryptographic proof to the UI.
Notifications are observed without altering the
original fallback/history rendering. A signed-envelope conversationId becomes
a baseline tag ONLY after router dispatch and historyReceipt succeed. Welcome,
failed, forged and replayed calls have no baseline. Baseline is UI-only _meta,
never content or structuredContent. Envelope parsing alone is not verification.

## Actual Desktop A/B interpretation gates

1. Confirm staged paths, isolated HOME and new SessionStart hook; no production
   replacement. Reuse the explicitly selected existing synthetic project.
   Offline verification invokes no model. Real-host baseline collection requires
   a main Gemini invocation of the existing team_history tool in each conversation
   so the host hook can sign it. Do not initiate Codex turns. Empty manual welcome
   launches alone cannot establish the signed baseline.
2. Open conversations A, B in that same project and two split views of A. Record the visible active project/session
   externally as A/B/A1/A2, not private titles/paths/IDs.
3. Compare candidate tags across initialize, context change, input, request-meta
   result extension and trusted signed baseline. Switch A→B→A and repeat; test
   simultaneous split views and stale pane deliveries, not only sequential tabs.
4. A stable match to a verified parent baseline across switches is evidence only
   for that observed field/host version. Pane/view-only tags, missing metadata,
   stale tags, mismatches or inconsistent delivery do NOT establish current
   conversation identity. Welcome manual metadata has no signed parent baseline.
5. Record missing sources as unavailable, not success. Synthetic tests prove only
   instrumentation/correlation, not Desktop delivery, hook provenance, active
   pane authority or production safety. Never route, authorize or infer identity
   from these diagnostics. Parent owns real-host acceptance and deployment.

The focused test uses repository code as an installed-code fixture, an unchanged
existing synthetic Git root, real signed hook/router calls for empty A/B
conversation histories in that same project, forgery/replay rejection, and three
independent crafted UI views. It does not start Desktop or prove actual split
pane metadata delivery. No extra requests are generated by UI diagnostics.
