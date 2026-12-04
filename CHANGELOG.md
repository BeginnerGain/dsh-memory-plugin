# Changelog

All notable changes to this project are documented here. The full, version-by-version narrative (including design rationale and test notes) lives in [README.md](README.md#changes-in-061) and [README.zh-CN.md](README.zh-CN.md#061-变更摘要).

The store format has been unchanged since 0.5.0 — upgrades need no migration. 0.6.0 changes recall behaviour and rebuilds the derived index on the next start.

## [0.6.1] - 2026-12-02

One recall fix; no store format change.

### Fixed

- A word-boundary bigram (句就 / 试的 / 我发 …) no longer counts toward the two-term admission threshold. It still contributes to ranking; only real terms qualify. Real words that contain a function character (存在 / 现在 / 了解 / 目的 / 实在 …) are exempt through a small list.

### Documentation

- `test/admission-selftest.mjs` §19 pins the rule and its exception list; both READMEs gained a 0.6.1 change section.

## [0.6.0] - 2026-12-01

Derived index is rebuilt on the next start (`INDEX_VERSION` 5 → 6); stored records need no migration.

### Changed

- Documents longer than 600 characters are recalled through their subject (title + summary + tags) only; body vocabulary is not evidence.
- Dominance no longer compares a document with a short record, whose term counts are not comparable.
- Function words are filtered by class (pronouns/determiners, copulas, directional complements, time words, acknowledgements, connectives) instead of one at a time.
- An unconfirmed inference (`contextual` with no `user_statement` or `tool_observation` evidence) leaves dynamic recall after 60 days. Nothing is deleted and `memory search` still returns it.
- New top-level category `阅读记录`; `INDEX_CATEGORIES` is now 12 entries.

### Added

- `test/stale-inference-selftest.mjs`; `npm test` grew to 31 suites with that release.

## [0.5.14] - 2026-11-29

Release-review fixes, all covered by `test/security-hardening-selftest.mjs`.

### Fixed

- Awaiting the final injection-counter flush before closing storage; previously most of the batch could be lost on shutdown.
- Auto-merge failures no longer turn an already-committed `save` into an error, and gate refusals no longer fence the whole store.
- Auto-merge no longer overwrites the relation union it just built; merged-away records no longer leave a ghost index entry.
- User-supplied tags can no longer break the inverted index or pollute `Object.prototype` (`__proto__`, `constructor`).
- Digest sentinel stripping is robust against a fake marker inside stored card text; the legacy fallback recognises the current `showing N of M` header.
- Secret-looking user text is redacted before it reaches the debug log or `debug` tool output.
- The per-call `allowSensitive` tool argument is now a deprecated no-op; only the profile-level setting can relax the secret gate.
- `merge` content overrides pass the same write and forgotten-topic gates as a normal save.
- `readOnly` now suppresses the startup baseline, read-path usage counters, and `export`.
- Snapshot restore is confined to `$DSH_HOME`, outside the live store, and uses a non-overwriting copy.
- Session ids used for transcript replay must be a single safe path component.
- `createSnapshot` is injectable into the operations layer so the auto-merge recovery path can be fault-injected in tests.

### Added

- Optional real-host end-to-end smoke test (`test/host-smoke-selftest.mjs`): boots the packaged desktop runtime's real services, mounts the plugin, writes through the JSON backend, and reads the record back after a restart. Skips cleanly when no packaged runtime is installed.

### Documentation

- Corrected `identityRecords` default (4), `structural` importance threshold (5) and the `rescore` tool description.
- Added 0.5.14 change notes in both READMEs; `npm test` grew to 30 suites (29 portable + 1 optional host smoke).
- GitHub repository metadata and docs: `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, repository links and install-from-GitHub instructions.

## Previous releases

- [0.5.13](README.md#changes-in-0513) — four fault-injection defects (auto-merge snapshot, corrupt `tags`, index self-check, unavailable store).
- [0.5.12](README.md#changes-in-0512) — atomic counter mutations, unknown durable state, recovery boundaries.
- [0.5.11](README.md#changes-in-0511) — `approve` preserves the replaced record in history.
- [0.5.10](README.md#changes-in-0510) — `forget` receipt names the paths it touches.
- [0.5.9](README.md#changes-in-059) — `update` cannot rename onto another active title.
- [0.5.8](README.md#changes-in-058) — pending records stay pending; extraction cannot merge into protected memories.
- [0.5.7](README.md#changes-in-057) — dynamic admission fixes.
- [0.5.6](README.md#changes-in-056) — structural split of `index.js` and the action dispatcher.
- [0.5.5](README.md#changes-in-055) — prompt cost reductions and write receipts.
- [0.5.4](README.md#changes-in-054) — injection counters.
- [0.5.3](README.md#changes-in-053) — extraction prompt policy.
- [0.5.2](README.md#changes-in-052) — dynamic cool-down.
- [0.5.1](README.md#changes-in-051) — evidence badges.
- [0.5.0](README.md#changes-in-050) — preview results, cached digest, visible faults.

[0.6.1]: https://github.com/BeginnerGain/dsh-memory-plugin/releases/tag/v0.6.1
[0.6.0]: https://github.com/BeginnerGain/dsh-memory-plugin/releases/tag/v0.6.0
[0.5.14]: https://github.com/BeginnerGain/dsh-memory-plugin/releases/tag/v0.5.14
