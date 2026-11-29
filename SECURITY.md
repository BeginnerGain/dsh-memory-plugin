# Security Policy

## Supported versions

Security fixes are applied to the latest release. Older releases receive fixes only when a store-format migration makes upgrading impossible; in that case the fix is described in [CHANGELOG.md](CHANGELOG.md).

| Version | Supported |
|---|---|
| 0.5.14 | Yes |
| < 0.5.14 | No |

The store format has been stable since 0.5.0, so upgrading to the latest release needs no data migration.

## Reporting a vulnerability

**Please do not open a public GitHub Issue for a security problem.**

Use GitHub's private vulnerability reporting on this repository (**Security → Report a vulnerability**). If that is not enabled, contact the maintainers privately through the repository's owner before disclosing details publicly.

Include:

- the plugin version and DSH/Node versions;
- the action or input that triggers the issue (a minimal tool call is ideal);
- the impact you observed and the path you would expect to be blocked;
- any relevant lines from `$DSH_HOME/memory-plugin-debug.log`, with secrets redacted.

You should receive an acknowledgement within a few days. Please allow time for a fix and a release before public disclosure.

## Scope and trust model

The plugin runs inside the user's DeepSeek Harness process and has access to the profile's storage directory through the host's `storage` service. It is **not** a sandbox:

- `DSH_HOME` (or `~/.dsh`) is trusted environment configuration. Whoever can set it can redirect all storage paths.
- Model-facing tool arguments are untrusted. Destructive actions require `confirm: true`, snapshot restore targets are confined to `$DSH_HOME`, and session ids used for replay are restricted to one safe path component.
- Stored memory content is injected into the system prompt. It is framed as context, not instructions, and sentinel markers are stripped from recall seeds — but it is still untrusted text from the model's point of view.
- The secret gate rejects credential-looking content on writes. The profile-level `allowSensitive` setting disables it; the per-call tool argument was removed because the model could set it itself.
- `readOnly` disables every write path, including usage counters, the write-log baseline, and the Markdown export.

Reports about prompt-injection content that merely persuades the model to do something are usually addressed as documentation or prompt-hardening changes; reports that break a path boundary, bypass a gate, or write outside `$DSH_HOME` are treated as security bugs.
