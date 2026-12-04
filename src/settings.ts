import { App, Notice, PluginSettingTab, Setting, SuggestModal, TFolder, normalizePath } from "obsidian";
import SpellbookPlugin, { SyncDirection } from "./main";
import { createSettingsGroup } from "./utils/settings-compat";

export type SyncBehavior = "bidirectional" | "authoritative-add-only";

export interface SpellbookSettings {
	spellbookFolder: string;
	syncBehavior: SyncBehavior;
	syncOnOpen: boolean;
	syncIntervalMinutes: number;
	lastSyncTime: string | null;
	lastSyncStatus: "idle" | "syncing" | "error";
	lastSyncError: string | null;
	lastSourceWordCount: number;
	lastHostWordCount: number;
	lastAddedWordCount: number;
	// Non-synced, runtime-only fields (do not persist to data.json)
	dictionaryPath: string | null;
	dictionaryPathError: string | null;
	hostDictionaryError: string | null;
}

export const DEFAULT_SETTINGS: SpellbookSettings = {
	spellbookFolder: "spellbook",
	syncBehavior: "bidirectional",
	syncOnOpen: false,
	syncIntervalMinutes: 0,
	lastSyncTime: null,
	lastSyncStatus: "idle",
	lastSyncError: null,
	lastSourceWordCount: 0,
	lastHostWordCount: 0,
	lastAddedWordCount: 0,
	dictionaryPath: null,
	dictionaryPathError: null,
	hostDictionaryError: null,
};

export class SpellbookSettingTab extends PluginSettingTab {
	plugin: SpellbookPlugin;
	private statusArea: HTMLTextAreaElement | null = null;
	private intervalDescEl: HTMLElement | null = null;
	private refreshTimerId: number | null = null;

	constructor(app: App, plugin: SpellbookPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	refresh(): void {
		this.display();
	}

	display(): void {
		const {containerEl} = this;

		containerEl.empty();
		this.clearRefreshTimer();
		this.statusArea = null;
		this.intervalDescEl = null;

		const sourceGroup = createSettingsGroup(containerEl, "Spellbook folder", this.plugin.manifest.id);
		sourceGroup.addSetting((setting) => {
			setting
				.setName("Word list folder")
				.setDesc("Vault folder holding your word list files. Every .md file inside feeds the spell check dictionary; only random.md (append-only) and audit.md are ever written by the plugin.")
				.addText((text) => {
					text
						.setPlaceholder("spellbook")
						.setValue(this.plugin.settings.spellbookFolder)
						.onChange(async (value) => {
							const normalized = normalizePath(value.trim());
							await this.plugin.updateSettings({ spellbookFolder: normalized });
						});
				})
				.addButton((button) => {
					button.setButtonText("Browse").onClick(() => {
						new FolderSuggestModal(this.app, (folder) => {
							void this.plugin.updateSettings({ spellbookFolder: folder.path });
						}).open();
					});
				})
				.addButton((button) => {
					button.setButtonText("Create").setTooltip("Create the folder with a random.md starter file").onClick(() => {
						void this.plugin.createWordFolder();
					});
				});
		});

		const folderExists = this.plugin.getSpellbookFolder() !== null;
		if (!folderExists) {
			sourceGroup.addSetting((setting) => {
				setting
					.setName("Folder missing")
					.setDesc(`"${this.plugin.getSpellbookFolderPath()}" does not exist in this vault yet. Create it or point the setting at an existing folder of word lists.`);
			});
		}

		sourceGroup.addSetting((setting) => {
			setting
				.setName("Sync behavior")
				.setDesc("Choose how automatic syncs reconcile words. Bi-directional also captures dictionary-only words into random.md.")
				.addDropdown((dropdown) => {
					dropdown
						.addOption("bidirectional", "Bi-directional merge (default)")
						.addOption("authoritative-add-only", "Folder → dictionary (add-only)")
						.setValue(this.plugin.settings.syncBehavior)
						.onChange(async (value) => {
							await this.plugin.updateSyncBehavior(value as SyncBehavior);
						});
				});
		});

		const syncGroup = createSettingsGroup(containerEl, "Sync trigger", this.plugin.manifest.id);
		syncGroup.addSetting((setting) => {
			setting
				.setName("Manual sync")
				.setDesc("Run a sync immediately.")
				.addButton((button) => {
					button.setButtonText("Sync now").onClick(() => {
						void this.plugin.syncNow("manual", this.plugin.getDefaultDirection());
					});
				});
		});

		syncGroup.addSetting((setting) => {
			setting
				.setName("On vault open")
				.setDesc("Run a sync when the vault opens.")
				.addToggle((toggle) => {
					toggle
						.setValue(this.plugin.settings.syncOnOpen)
						.onChange(async (value) => {
							await this.plugin.updateSyncOnOpen(value);
						});
				});
		});

		syncGroup.addSetting((setting) => {
			setting
				.setName("Interval (minutes)")
				.setDesc(this.buildIntervalDesc())
				.addText((text) => {
					text
						.setPlaceholder("0")
						.setValue(String(this.plugin.settings.syncIntervalMinutes))
						.onChange(async (value) => {
							const parsed = Number.parseInt(value, 10);
							await this.plugin.updateSyncInterval(Number.isFinite(parsed) ? parsed : 0);
						});
				});
			this.intervalDescEl = setting.descEl;
		});

		const oneWayGroup = createSettingsGroup(containerEl, "One-way actions", this.plugin.manifest.id);
		oneWayGroup.addSetting((setting) => {
			setting
				.setName("Careful with the first one")
				.setDesc("Overwriting the dictionary removes words the folder does not contain. Capturing into random.md never removes anything.");
		});

		const addOneWayButton = (setting: Setting, label: string, direction: SyncDirection, desc: string) => {
			setting
				.setName(label)
				.setDesc(desc)
				.addButton((button) => {
					button.setButtonText("Run").onClick(() => {
						void this.plugin.syncNow("manual", direction);
					});
				});
		};

		oneWayGroup.addSetting((setting) => {
			addOneWayButton(
				setting,
				"Overwrite dictionary from folder",
				"authoritative-to-local",
				`The dictionary becomes exactly the words in the folder; words the folder lacks are removed from the dictionary. An empty folder clears the dictionary.`
			);
		});

		oneWayGroup.addSetting((setting) => {
			addOneWayButton(
				setting,
				"Capture dictionary words into random.md",
				"local-to-authoritative",
				`Appends words that exist only in the spell check dictionary to random.md. Nothing is removed or reordered.`
			);
		});

		const auditGroup = createSettingsGroup(containerEl, "Unused-word audit", this.plugin.manifest.id);
		auditGroup.addSetting((setting) => {
			setting
				.setName("Audit unused words")
				.setDesc(`Scan the vault and write ${this.plugin.getFolderPath("audit.md")}: dictionary words that appear in no note outside the spellbook folder, split into prunable and protected-by-curated-files.`)
				.addButton((button) => {
					button.setButtonText("Run audit").onClick(() => {
						void this.plugin.runUnusedWordAudit();
					});
				});
		});
		auditGroup.addSetting((setting) => {
			setting
				.setName("Prune unused words")
				.setDesc(`Remove prunable unused words from the spell check dictionary and from random.md. A confirmation dialog lists the words first; curated files are never touched.`)
				.addButton((button) => {
					button.setButtonText("Prune...").onClick(() => {
						void this.plugin.pruneUnusedWords();
					});
				});
		});

		const statusGroup = createSettingsGroup(containerEl, "Status", this.plugin.manifest.id);
		const status = this.plugin.settings;

		statusGroup.addSetting((setting) => {
			setting
				.setName("Status summary")
				.setDesc("Copyable summary of current sync status and build info.");

			const statusArea = setting.controlEl.createEl("textarea", {
				cls: "spellbook-status",
			});
			statusArea.value = this.buildStatusText();
			statusArea.rows = 13;
			statusArea.readOnly = true;
			this.statusArea = statusArea;
		});

		statusGroup.addSetting((setting) => {
			const desc = status.dictionaryPath ?? (status.dictionaryPathError ?? "Unavailable");
			setting
				.setName("Host dictionary file path")
				.setDesc(desc);

			if (status.dictionaryPath) {
				setting.addExtraButton((button) => {
					button
						.setIcon("copy")
						.setTooltip("Copy path to clipboard")
						.onClick(async () => {
							try {
								await navigator.clipboard.writeText(status.dictionaryPath ?? "");
								new Notice("Dictionary path copied.");
							} catch (error) {
								console.error("[spellbook] Failed to copy path", error);
								new Notice("Failed to copy dictionary path.");
							}
						});
				});
			}
		});

		this.startRefreshTimer();
	}

	private buildStatusText(): string {
		const status = this.plugin.settings;
		const env = this.plugin.getEnvironmentInfo();
		const lines = [
			`Plugin version: ${this.plugin.buildInfo.version}`,
			`Git hash: ${this.plugin.buildInfo.gitHash}`,
			`Obsidian version: ${env.obsidianVersion}`,
			`Platform: ${env.platform} (${env.arch})`,
			`OS version: ${env.osVersion}`,
			`Electron: ${env.electronVersion}`,
			`Chrome: ${env.chromeVersion}`,
			`Node: ${env.nodeVersion}`,
			`Current status: ${status.lastSyncStatus}`,
			`Spellbook folder: ${this.plugin.getSpellbookFolderPath()}`,
			`Sync behavior: ${status.syncBehavior}`,
			`Sync trigger: on-open ${status.syncOnOpen ? "enabled" : "disabled"}, interval ${status.syncIntervalMinutes} min`,
			`Last sync time: ${status.lastSyncTime ?? "Never"}`,
			`Time until next sync: ${formatNextSync(this.plugin.getNextSyncAt())}`,
			`Last error: ${status.lastSyncError ?? "None"}`,
			`Host dictionary word count: ${status.hostDictionaryError ?? `${status.lastHostWordCount} word(s)`}`,
			`Spellbook folder word count: ${status.lastSourceWordCount} word(s)`,
			`Last sync added: ${status.lastAddedWordCount} word(s)`,
			`Host dictionary file path: ${status.dictionaryPath ?? (status.dictionaryPathError ?? "Unavailable")}`,
		];
		return lines.join("\n");
	}

	private buildIntervalDesc(): string {
		const base = "Set to 0 to disable scheduled syncs.";
		if (this.plugin.settings.syncIntervalMinutes <= 0) {
			return base;
		}
		return `${base} Next sync in ${formatNextSync(this.plugin.getNextSyncAt())}.`;
	}

	private startRefreshTimer(): void {
		if (this.plugin.settings.syncIntervalMinutes <= 0) {
			return;
		}
		this.refreshTimerId = window.setInterval(() => {
			if (this.statusArea) {
				this.statusArea.value = this.buildStatusText();
			}
			if (this.intervalDescEl) {
				this.intervalDescEl.setText(this.buildIntervalDesc());
			}
		}, 1000);
	}

	private clearRefreshTimer(): void {
		if (this.refreshTimerId !== null) {
			window.clearInterval(this.refreshTimerId);
			this.refreshTimerId = null;
		}
	}
}

function formatNextSync(nextSyncAt: number | null): string {
	if (!nextSyncAt) {
		return "Not scheduled";
	}
	const remainingMs = nextSyncAt - Date.now();
	if (remainingMs <= 0) {
		return "Due now";
	}
	const totalSeconds = Math.ceil(remainingMs / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes === 0) {
		return `${seconds}s`;
	}
	if (minutes < 60) {
		return `${minutes}m ${seconds}s`;
	}
	const hours = Math.floor(minutes / 60);
	const remainderMinutes = minutes % 60;
	return `${hours}h ${remainderMinutes}m`;
}

class FolderSuggestModal extends SuggestModal<TFolder> {
	private readonly onSelect: (folder: TFolder) => void;

	constructor(app: App, onSelect: (folder: TFolder) => void) {
		super(app);
		this.onSelect = onSelect;
		this.setPlaceholder("Select a folder");
	}

	getSuggestions(query: string): TFolder[] {
		const lower = query.toLowerCase();
		return this.app.vault
			.getAllLoadedFiles()
			.filter((file): file is TFolder => file instanceof TFolder && file.path !== "/")
			.filter((folder) => folder.path.toLowerCase().includes(lower));
	}

	renderSuggestion(folder: TFolder, el: HTMLElement): void {
		el.createDiv({ text: folder.path });
	}

	onChooseSuggestion(folder: TFolder): void {
		this.onSelect(folder);
	}
}
