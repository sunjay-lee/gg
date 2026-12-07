# Private global dispatch acceptance

Run `node verification/global-dispatch/stage.mjs`. This creates a fresh private
`${TMPDIR:-/tmp}/global-dispatch-*` directory and named installable package; it does
not install anything. Node and git are required. No task inputs or README codes
are logged. The key and ledger live outside the installable package in a sibling
private directory; both endpoints read that one directory via launch configuration.
Never distribute that directory as a plugin resource.

The package exposes only eager team_run, with an exact-name PreToolUse hook.
Call team_run without business arguments. The host owns and adds its
`toolSummary` string requirement; the plugin does not advertise that field or
duplicate it in `required`. If observed at either endpoint, this display metadata
must be a non-empty single-line string of at most 80 characters.
The adapter tolerates its removal by the host, discards it before constructing
signed arguments, and never forwards, stores, logs or returns its value.
The model cannot select a goal,
role or files. Both endpoints independently inject the immutable synthetic goal,
explorer and README.md before signing or consuming the proof. Signed
arguments bind one canonical workspace and are atomically consumed before any
project transport. The existing project server runs with the verified root,
private state, all-native flash presets and `/bin/false` Codex.

Deployment plan (manual, not performed): copy the entire staged base preserving
0700 directories/0600 private files to the desired private location. Update the
two canonical roots in the sibling private/config.json, preset project fields and their
SHA256 filenames, plus absolute hook/MCP executable paths and GLOBAL_DISPATCH_STATE
in both endpoint configurations. Keep the package,
projects, key, ledger and server-state together; never reset ledger while stamps
can remain valid. Alternatively restage at the destination and use its fresh
projects/state. Register only this named package using the host's normal local
plugin installation mechanism; do not enable rules globally. Explicitly request
the synthetic test in A or B. No unrelated conversations should dispatch.

Rollback: disable/remove only agent-team-global-dispatch from the host, terminate
its MCP process, wait at least 30 seconds for stamps to expire, then archive or
delete only the verified staged base. Preserve unrelated configuration. No host
configuration is edited by staging.

`host_required`, `started:false` is a routing report, NOT sub-session execution.
Native execution requires a separate explicit host invoke_subagent call with the
packaged gg-explorer-flash definition. Tests only simulate hook and MCP dispatch.
