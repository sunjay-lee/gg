# Configuration account contract

Available only with `experimentalTeamHistory`, alongside the existing app-only
model catalog. No UI changes are included.

- Call `team_account_status_read` with `{}` (optional existing `toolSummary`
  accepted). Other arguments, including `userGesture`, are rejected.
- Read `result._meta["gg/accountStatus"]`:
  `{account: "chatgpt" | "apiKey" | "signedOut" | "unsupported" | "unknown"}`.
  Static external sign-in instructions are in `result.content[0].text`.
- `result._meta["gg/accountCommands"]` is a separate `{login, logout}` object
  containing POSIX-shell-copyable commands pinned to the validated installation's
  executable and `HOME`/`CODEX_HOME`. They contain installation paths only, not
  credentials; keep these private UI metadata out of model context. Show/copy
  these strings only, never execute them from the pane or MCP bridge.
- Status contains no email, account/login IDs, tokens, or URLs. `unknown`
  means unknown/offline/missing executable/protocol failure, not signed out.
  Each read starts a fresh initialized app-server connection, uses
  `account/read` with `refreshToken: false`, then closes it. No auth-file reads.
- Existing ChatGPT login needs no login. API-key/other accounts must not be
  silently replaced. An optional user-facing sign-in action may **display**
  the external instructions; it must not execute the command. The user runs
  official `codex login` using the configured executable and `CODEX_HOME` in
  their own terminal. No login/logout tool exists; app visibility and caller
  metadata are not evidence of a trusted gesture.
- For explicit sign-out the user may copy and run the `logout` command in their
  terminal. Official `codex logout --help` describes removal of stored
  authentication credentials. Warn that this affects the configured shared
  Codex home and subsequent jobs; never infer consent from a model request.
  Afterwards refresh status/catalog. No account mutation is issued by this
  integration, including through official app-server `account/logout`.
- Afterwards explicitly refresh this status and `team_model_catalog_read`.
  Account status does not grant model access or bypass pinned model policy.
  Catalog availability is independent; do not infer login from catalog results.

Do not forward private metadata into model context or persist it as history.
No URL is opened and no token importing/exporting is supported.
