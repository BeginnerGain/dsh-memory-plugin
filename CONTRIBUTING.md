# Contributing

Thanks for helping improve the memory plugin. This document covers the local workflow; the behaviour and design rationale are in [README.md](README.md).

## Prerequisites

- Node.js **>= 22.15.0** (the transcript replay path uses `node:zlib` zstd decompression).
- A DeepSeek Harness profile if you want to exercise the plugin inside a real host. No host is needed for the test suite.

## Local checks

```bash
npm test              # every suite under test/, each in its own process; stops at the first failure
npm run release:check # manifest, tarball contents, version/README agreement, locale, imports
```

Both must pass before a pull request is reviewed. `npm test` currently runs 30 suites in about 30 seconds (one optional host-smoke suite skips cleanly without a packaged desktop runtime). The fault-injection suites (`fault-*-selftest.mjs`) are the ones to extend when changing store, index, extraction, snapshot, or recovery behaviour.

A focused suite can be run directly:

```bash
node test/security-hardening-selftest.mjs
```

`test/host-smoke-selftest.mjs` is the optional end-to-end gate: when a packaged DeepSeek Harness desktop runtime is available it boots the real `systemPrompt` / `storage` / `tools` graph, mounts the plugin, writes a record through the JSON backend, and reads it back after a host restart. Set `DSH_DESKTOP_EXE` if the executable is outside the standard location. Without a packaged runtime it prints `SKIPPED` and exits 0, so `npm test` stays portable. Run it deliberately before shipping a release if you have a desktop install.

## Where code belongs

`index.js` is only the composition root: it parses settings, builds the store and the surrounding pieces, wires them into the host, and tears them down. Everything with a job of its own lives in `lib/`. The action split follows the advertised tool surface — `CORE_ACTIONS` and `ADMIN_ACTIONS` in `lib/tool-schema.js` — so a new action must be added both to the schema and to the matching `lib/actions-*.js` group.

Changing anything under `lib/` requires **restarting DSH**; the host loads plugin code at startup and does not hot-reload it.

## Rules the code relies on

- **Deterministic gates stay deterministic.** Secret-looking content, the forgotten list, size limits, and same-title conflicts are checked before a write. A convenience path (auto-merge, extraction, rescore) must not bypass them.
- **A committed write must not be reported as a failure.** If a post-commit step (auto-merge, history, audit) fails, degrade that step and keep the save successful.
- **Best-effort subsystems do not take the host down.** Record the failure through `Faults` and keep the conversation running; the fault must clear itself on the next success.
- **No multi-record operation without a recovery point.** `snapshotBeforeBulk: false` disables automatic snapshots and therefore auto-merge as well.
- **Read-only really means no writes**, including counters, baseline entries, and filesystem exports.
- **Tool arguments are not authorization.** Destructive actions require `confirm: true`; snapshot targets and session ids are constrained to safe paths.

## Adding a change

1. Add or extend a `test/*-selftest.mjs` that fails on the old behaviour.
2. Make the fix in `lib/` (or `index.js` only for wiring).
3. Run `npm test` and `npm run release:check`.
4. Add a `## Changes in <version>` section at the **top** of both READMEs and an entry in [CHANGELOG.md](CHANGELOG.md). `release:check` requires the newest README section to equal `package.json#version`.
5. Bump `version` in `package.json`. No store format change means no migration code; if the format changes, say so explicitly and provide a migration path.

## Reporting bugs and security issues

Use GitHub Issues for bugs, with DSH version, Node version, and the relevant lines from `$DSH_HOME/memory-plugin-debug.log` (redact anything sensitive first). For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

By contributing you agree that your work is licensed under the [MIT License](LICENSE).
