# Security

## Design boundaries

- **Host-only, local-only.** Token Thrift registers one `tools/post-execute` listener and one `token_thrift` tool. It makes no model calls and no network requests.
- **No third-party dependencies and no install scripts.** The package is plain ESM JavaScript; `package.json` has no `dependencies` and no lifecycle scripts.
- **Recoverable by default.** Every lossy path (trimming or duplicate folding) saves the complete original to the host-managed spill store first. If the spill store is unavailable, the write fails, or the result would not become meaningfully smaller, the original result is passed through untouched.
- **Errors fail open.** Unexpected errors are logged as warnings and the original tool result is returned, so a successful tool call does not turn into an error result.
- **Data touched.** Tool result text from the current session is held in memory for statistics and deduplication (bounded maps), and may be written to spill files only through the host's `ctx.spillStore.saveText()`. No credentials or configuration are collected by the plugin.

## Reporting a vulnerability

Please report security issues privately through GitHub's
[Report a vulnerability](https://github.com/AKAPatience/dsh-token-thrift/security/advisories/new)
form on this repository. Do not open a public issue for an unpatched vulnerability.

Include the affected version, reproduction steps, and the expected impact.
