# Changelog

All notable changes to Spellbook are documented here.
This project keeps a log similar to [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.0] - 2026-12-04

First release of **Spellbook**, a fork of [Dictionary Sync](https://github.com/kquinsland01/obsidian-plugin-dictionary-sync) by David V. Kimball (upstream archived).

### Added

- **Add selection to dictionary**: right-click menu item and command palette command that take the current selection (or the word under the cursor) and add it to both the source note and the spell check dictionary in one step.
- **Auto-sync on note change**: opt-in toggle that triggers a sync (debounced) whenever the source note is modified, replacing interval polling.
- **Unused-word audit**: command that scans every vault note and writes a report listing dictionary words that appear nowhere else, so years of add-only syncing can be pruned safely.

### Fixed

- Obsidian `%%` comments (single-line `%% like this %%` and multi-line blocks) are no longer synced as dictionary words.
- Text after the first whitespace on a line is ignored; previously the entire line, spaces included, was treated as a single word. Markdown prefixes (`#`, `-`, `>`, `1.`) are stripped first.
- Removed dead code paths from the word extraction module (`extractWordsFromNote` and its helpers were never called).
