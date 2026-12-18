# Changelog

Notable changes, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.4] — 2026-12-18

### Changed

- Richer plugin descriptions in `package.json` and both locale files (the old
  text still talked about "root directories" and left out the skip-directory
  and CJK-search behaviour). The market-facing description is updated in the
  awesome-dsh-plugin catalog PR.

## [1.0.3] — 2026-12-15

### Fixed

- Both HTTP routes now ask the Host's connection gate (`ctx.connection.admit`)
  before answering, and fail closed when that service or `admit` is missing.
  The catalog review flagged them as "registers HTTP routes without DSH route
  admission"; any page on the machine could otherwise reach session text, file
  paths and both write endpoints through a legacy DSH route table.

## [1.0.2] — 2026-11-27

### Changed

- Default content-search extensions are re-cut to 48 high-frequency formats
  (documents, common languages, config files) instead of the previous 77.
  Anything else is one click away in the panel. This list only affects file
  contents; file names are never filtered.
- Default skipped directories grow to 43 and now include in-project SDK trees
  seen in real repositories: `library` (ThinkPHP / Unity `Library`) and
  `thinkphp`. Upload directories are deliberately *not* skipped — add them
  yourself when the noise outweighs the use.
- The settings navigation row now uses the plugin's own glyph through
  `settings.section.icon`; before it kept the shell's generic gear, which is
  why the icon looked unchanged no matter what `icon.svg` said.

## [1.0.1] — 2026-11-27

### Fixed

- New icon: a document with a highlighted line instead of a magnifier. The old
  glyph was hard to tell apart from every other lens-shaped icon at row size.

### Changed

- Settings page reworked. The extension list is always visible — greyed out with
  an "(applies once file contents is on)" badge when file-content search is off —
  instead of disappearing with the switch.
- The raw "indexed directories" text field is gone, because it read as a required
  setting. Scope is now one sentence of defaults plus an opt-in "only index the
  directories I list" switch with an explicit list.

### Added

- **Skipped directories are the user's choice.** 41 defaults (node_modules,
  vendor, third_party, externals, dist, build, obj, cache, runtime, logs, …) are
  listed as ticked chips; untick any to index it again, or add your own name.
  Dot-directories stay always-skipped.
- Settings gain `skipDirectories` and `restrictRoots`; an empty skip list means
  nothing is skipped, and a restriction without paths keeps the default scope.

## [1.0.0] — 2026-11-27

### Added

- **`@` search source for session messages.** A private SQLite FTS5 index over
  what people typed and what the model answered, segmented into ASCII words plus
  CJK character bigrams, so an unspaced Chinese phrase is findable. Tool
  arguments, tool output, and Harness-delivered runtime notices are excluded.
- **`@` search source for file names.** A `readdir` walk records workspace paths
  only — no file is opened — and matches names, paths, and directory segments.
  Picking a row inserts an `@path` mention; results are limited to the current
  session's directory because that is what the mention resolves against.
- **Optional file-content search**, off by default. When enabled, only the ticked
  extensions are read (≤128 KB each), binary and machine-generated files are
  skipped, and only tokens are stored — excerpts come from disk at query time.
- **Settings → 搜索 page** with three switches, a tickable extension list
  (select all / none / reset / add a custom extension), root directories, live
  index counts, and save-with-feedback. Disabling content search drops its index.
- Directory browsing is left to the shipped `@` source: a quoted path, a Tab
  drill, or a trailing slash suppresses this plugin's rows.
- Session directories are resolved on the Host (`ctx.workingDirectory`), so the
  browser never has to know the working directory for file hits.
- 61 Host checks and 14 client checks, covering segmentation, extraction,
  incremental re-indexing, settings normalization/persistence, name and content
  search, index pruning, and the `@` source's request/insert contract.

### Notes

- No dependencies and no build step: plain JavaScript on both halves.
- The derived index and settings live under
  `$DSH_HOME/storages/session-content-search/` and can be deleted at any time.
