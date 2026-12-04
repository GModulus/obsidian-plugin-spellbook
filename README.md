<!-- omit from toc -->
# Obsidian Spellbook Plugin

Synchronize Obsidian's spell check dictionary with a note in your vault — so your custom words travel between devices with your vault, not despite it.

**Spellbook** is a fork of the (archived) [Dictionary Sync](https://github.com/kquinsland01/obsidian-plugin-dictionary-sync) plugin by David V. Kimball. The upstream project and its design remain the foundation; Spellbook fixes its word-extraction bugs and adds workflow features.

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

One vault note is the **source note** — the authoritative word list. Spellbook keeps it and the spell check dictionary in sync:

- **Bi-directional merge** (default): both sides get the union of all words.
- **Authoritative → local (add-only)**: words from the note are added to the dictionary; nothing is removed.
- One-way overwrites are available from the settings tab and are marked destructive: *authoritative → local* removes dictionary words that are not in the note, and *local → authoritative* rewrites the note from the dictionary.

## Features

- **Sync on demand** via the command palette (`Sync dictionary now`), the settings tab, on vault open, on an interval, or automatically after the source note changes (debounced).
- **Add selection to dictionary**: right-click a word (or any selection) in the editor, or run `Add selection or word under cursor to dictionary`, and Spellbook appends it to the source note *and* the spell check dictionary in one step.
- **Unused-word audit**: `Audit unused dictionary words` scans every note in the vault and writes a report listing dictionary words that appear nowhere else — candidates for pruning after years of add-only syncing. The report note tells you how to prune safely.
- **Status summary** in the settings tab: plugin/Obsidian/Electron/OS versions, word counts, next scheduled sync, and last error, all copy-pasteable for bug reports.

All features use Obsidian's plugin APIs plus Electron's spell checker APIs, so they behave the same on Linux, macOS, and Windows.

## Word list format

The source note is a plain list: **one word per line**. When reading the note, Spellbook ignores:

- YAML frontmatter
- fenced code blocks
- Obsidian `%% comments %%`, both single-line and multi-line
- HTML comments (`<!-- ... -->`)
- any text after the first whitespace on a line (so `frendly my favorite spelling` syncs `frendly`)
- markdown list/heading/quote prefixes (`-`, `1.`, `#`, `>`), which are stripped before the word is read

Case is preserved as written. The spell checker treats case variations separately.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Source note | — | Vault path of the authoritative word list |
| Sync behavior | Bi-directional merge | How automatic syncs reconcile the two sides |
| On vault open | off | Sync when the vault loads |
| On note change | off | Debounced sync after the source note is modified |
| Interval | 0 (off) | Sync every N minutes |
| Audit report note | `Spellbook Audit.md` | Where the unused-word report is written |

The destructive one-way syncs and the status summary live in the settings tab as well.

## Limitations

- **Desktop only.** The spell check dictionary is an Electron feature; mobile Obsidian has no equivalent API to sync against.
- The plugin needs Obsidian 1.11.0 or newer.
- One-way *authoritative → local* removal depends on Obsidian exposing dictionary removal; when unavailable the plugin warns and adds without removing.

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
