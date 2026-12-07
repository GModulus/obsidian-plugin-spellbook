<!-- omit from toc -->
# Obsidian Spellbook Plugin

Synchronize Obsidian's spell check dictionary with word-list notes in your vault — so your custom words travel between devices with your vault, not despite it.

**Spellbook** is a fork of the (archived) [Dictionary Sync](https://github.com/kquinsland01/obsidian-plugin-dictionary-sync) plugin by David V. Kimball. The upstream project and its design remain the foundation; Spellbook fixes its word-extraction bugs and reworks the storage model so word lists can be organized into files.

![Spellbook settings tab: word list folder, sync behavior, and sync triggers](images/settings.png)

## Contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Features](#features)
- [Word list format](#word-list-format)
- [Settings](#settings)
- [Limitations](#limitations)
- [Installing](#installing)
- [Building from source](#building-from-source)
- [Credits and license](#credits-and-license)

## Why this exists

Early versions of Obsidian stored the spell check dictionary inside the vault. They no longer do: custom dictionary words live in the Electron app's data directory, outside the vault. That makes it impossible to carry your words between devices with Obsidian Sync (or any vault-sync tool). Years of forum requests agree this is annoying ([1](https://forum.obsidian.md/t/sync-for-spellcheck-user-dictionary/29796), [2](https://forum.obsidian.md/t/spellcheck-dictionary-be-an-editable-note/77046), [3](https://forum.obsidian.md/t/dictionary-sync-tool/53572)).

External scripts that edit the dictionary file directly are fragile: Obsidian must be closed, or Electron overwrites the file. Spellbook instead uses the APIs Obsidian exposes to plugins to read and write the spell check dictionary while Obsidian is running. No restart dance.

## How it works

One vault **folder** (default `spellbook/`) holds your word lists, split into as many notes as you like: `medical-terms.md`, `names.md`, `gaming.md` — organize them however you want. On every sync Spellbook reads **all** `.md` files in the folder and reconciles their words with the spell check dictionary:

- **Bi-directional merge** (default): every folder word is added to the dictionary, and words found *only* in the dictionary are captured into `random.md`. Both sides end up with the union.
- **Folder → dictionary (add-only)**: folder words are added to the dictionary; nothing is removed and nothing is captured.
- One-way actions in the settings tab: *overwrite dictionary from folder* is destructive (the dictionary becomes exactly your folder's words); *capture dictionary words into random.md* is purely additive.

Your curated files are **read-only**: Spellbook parses them but never rewrites, re-sorts, or deletes them. The only files the plugin writes are:

- `random.md` — append-only landing zone for words added via right-click and for dictionary-only words captured on sync. Move those words into curated files whenever you like; sync doesn't care which file a word lives in.
- `audit.md` — the unused-word report, fully generated (see below).

## Features

- **Sync on demand** via the command palette (`Sync dictionary now`), the settings tab, on vault open, or on an interval.
- **Add selection to dictionary**: right-click a word (or any selection) in the editor, or run `Add selection or word under cursor to word list and dictionary`, and Spellbook adds it to the spell check dictionary *and* appends it to `random.md` in one step — deduplicated case-insensitively against every file in the folder.
- **Unused-word audit**: `Audit unused dictionary words` scans every note in the vault and writes `audit.md` listing dictionary words that appear nowhere outside the spellbook folder. The report splits them into **prunable** words and **protected** words (kept because you deliberately put them in a curated file).
- **Prune unused words**: `Prune unused dictionary words` shows a confirmation modal listing what would go, then deletes prunable words from the dictionary and from `random.md`. Curated files are never touched; the audit note records the pruned words so you can paste them back to undo.
- **Status summary** in the settings tab: plugin/Obsidian/Electron/OS versions, word counts, next scheduled sync, and last error, all copy-pasteable for bug reports.

Right-clicking a misspelled word shows one action that covers both sides — the vault word file *and* the local dictionary:

![Editor right-click menu with Add "apujat" to Spellbook and dictionary](images/add-word-menu.png)

All features use Obsidian's plugin APIs plus Electron's spell checker APIs, so they behave the same on Linux, macOS, and Windows.

After an audit and a prune, the report note records exactly what was removed and how to undo it:

![Audit report note listing pruned words with an undo recipe](images/audit-report.png)

## Word list format

Word files are plain lists: **one word per line**. When reading any file in the folder, Spellbook ignores:

- YAML frontmatter
- fenced code blocks
- Obsidian `%% comments %%`, both single-line and multi-line
- HTML comments (`<!-- ... -->`)
- any text after the first whitespace on a line (so `frendly my favorite spelling` syncs `frendly`)
- markdown list/heading/quote prefixes (`-`, `1.`, `#`, `>`), which are stripped before the word is read

Case is preserved as written. The spell checker treats case variations separately.

`random.md` starts with a header comment and is then just one word per line:

![random.md word list in reading view with the managed-by-Spellbook comment](images/random-word-list.png)

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Word list folder | `spellbook` | Vault folder whose `.md` files feed the dictionary; **Create** makes it with a starter `random.md` |
| Sync behavior | Bi-directional merge | How automatic syncs reconcile the two sides |
| On vault open | off | Sync when the vault loads |
| Interval | 0 (off) | Sync every N minutes |

The one-way actions, the audit/prune buttons, and the status summary live in the settings tab as well.

## Limitations

- **Desktop only.** The spell check dictionary is an Electron feature; mobile Obsidian has no equivalent API to sync against.
- The plugin needs Obsidian 1.13.0 or newer.
- One-way *overwrite dictionary from folder* and prune depend on Obsidian exposing dictionary removal; when unavailable the plugin warns and only adds.
- `audit.md` inside the folder is reserved for the plugin's report; word files elsewhere in the vault (outside the folder) are treated as prose, not word lists.

## Installing

**Community store (preferred, once listed):** Settings → Community plugins → Browse → search "Spellbook".

**Manual:** download `main.js`, `manifest.json`, and `styles.css` from the [latest release](https://github.com/GModulus/obsidian-plugin-spellbook/releases/latest) into `<vault>/.obsidian/plugins/spellbook/`, then enable Spellbook under Settings → Community plugins.

## Building from source

```bash
npm ci
npm run build
```

This type-checks and bundles to `main.js`. Copy `main.js`, `manifest.json`, and `styles.css` into your vault's `.obsidian/plugins/spellbook/` directory (or point a dev build at a test vault).

## Credits and license

Forked from [obsidian-plugin-dictionary-sync](https://github.com/kquinsland01/obsidian-plugin-dictionary-sync) © David V. Kimball, and before that from his [obsidian-dictionary-sync-tool](https://github.com/kquinsland/obsidian-dictionary-sync-tool) and [obsidian-dict-sync](https://github.com/kquinsland/obsidian-dict-sync).

MIT — see [LICENSE](LICENSE).
