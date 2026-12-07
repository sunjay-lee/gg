# One desktop acceptance (explicit user approval required)

This package is staged only, never installed automatically. Use its single empty
canonical Git project. Open two main chats in that project. In A call eager
team_run with only title `Acceptance A`; in B use only title `Acceptance B`.
Omit stamp. Goal, role `explorer`, and files `[]` are fixed internally at both
the trusted hook and MCP boundary; caller-supplied business fields are rejected.
An optional short host-owned toolSummary is tolerated and stripped, not advertised.
No real model, repository snapshot, panel, status,
list/read/continue tool, or host content access is involved.

After both compact receipts, wait one second, then run the explicit Node executable
from mcp_config.json with `cli.mjs validate`, setting CONVERSATION_WORKFLOW_STATE
to the staged private directory. Strict validation requires exactly two issued
and consumed invocations, distinct owners and completed persisted jobs.
Only pseudonymous scopes, fixed titles and task IDs enter evidence.

Lifecycle: EOF/signals close and reap router children; a 15-minute deadline also
closes the service. Stop/remove the temporary desktop package first, then run
`cli.mjs cleanup-secret` with the same environment. Remove the staged base after
reviewing evidence. Do not remove secrets while the acceptance is running.
No global install is performed by staging or tests.
