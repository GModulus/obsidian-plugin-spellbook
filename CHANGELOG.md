# Changelog

All notable changes to Spellbook are documented here.
This project keeps a log similar to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.0] - 2026-12-04

First release of **Spellbook**, a fork of [Dictionary Sync](https://github.com/kquinsland01/obsidian-plugin-dictionary-sync) by David V. Kimball (upstream archived).

### Changed (vs upstream)

- **Word-list folder instead of one source note**: words can live in any number of `.md` files inside a vault folder (default `spellbook/`), so you can organize them — `medical-terms.md`, `names.md`, whatever you like. Every file in the folder feeds the dictionary and is ingested read-only: Spellbook never sorts or rewrites curated files. `random.md` is the only word file the plugin writes, and only ever appends.
- Bidirectional sync captures dictionary-only words by **appending** them to `random.md`, leaving existing file contents and ordering untouched.

### Added

- **Add selection to dictionary**: right-click menu item and command palette command that take the current selection (or the word under the cursor) and add it to both the spell check dictionary and `random.md` in one step.
- **Unused-word audit**: command that scans every vault note and writes `audit.md`, listing dictionary words that appear nowhere else, split into prunable words and words protected by curated word files.
- **Prune unused words**: command with a confirmation modal that removes prunable words from the dictionary and from `random.md`; curated files are never touched, and the audit note records what was pruned so it can be pasted back.

### Fixed

- Obsidian `%%` comments (single-line `%% like this %%` and multi-line blocks) are no longer synced as dictionary words.
- Text after the first whitespace on a line is ignored; previously the entire line, spaces included, was treated as a single word. Markdown prefixes (`#`, `-`, `>`, `1.`) are stripped first.
- Removed dead code paths from the word extraction module (`extractWordsFromNote` and its helpers were never called).
