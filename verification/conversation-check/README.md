# Temporary conversation acceptance

Stage only: `node verification/conversation-check/stage.mjs`

No installation is performed. Use the returned package and empty git project only
for explicit temporary acceptance. Actual eager tool: team_run, with no business
arguments. Optional host toolSummary is validated then discarded, not advertised.
No content reads, model calls, dispatch, or native subagent execution occur.

The hook requires host workspacePaths and conversationId. It never accepts these
from model arguments. MCP verifies the signed envelope before returning only
`valid` and an opaque keyed short tag. Same project/conversation yields the same
tag. This does not establish MCP panel provenance or child-to-parent resolution.

State is explicit via CONVERSATION_CHECK_STATE; the repository CLI and copied CLI
both work. The private evidence.jsonl appends count, valid, tag only. Tokens and
raw IDs must never be printed or collected. Keep a single MCP writer: counts are
serialized by its input loop; concurrent independent writers are unsupported.
Validate with:

`CONVERSATION_CHECK_STATE=/returned/private node /returned/package/cli.mjs validate`

The validator requires exact fields, sequential positive counts, true validity,
24 lowercase hex tags, and newline-terminated records. Deployment and real host
acceptance remain the operator's responsibility.
