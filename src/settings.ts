import { App, Notice, PluginSettingTab, SettingDefinition, SettingDefinitionItem, normalizePath } from "obsidian";
import SpellbookPlugin, { SyncDirection } from "./main";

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
	private refreshTimerId: number | null = null;

	constructor(app: App, plugin: SpellbookPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	refresh(): void {
		this.update();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const status = this.plugin.settings;

		const oneWayAction = (name: string, desc: string, direction: SyncDirection): SettingDefinition => ({
			name,
			desc,
			action: () => {
				void this.plugin.syncNow("manual", direction);
			},
		});

		return [
			{
				type: "group",
				heading: "Spellbook folder",
				items: [
					{
						name: "Word list folder",
						desc: "Vault folder holding your word list files. Every .md file inside feeds the spell check dictionary; only random.md (append-only) and audit.md are ever written by the plugin.",
						control: { type: "folder", key: "spellbookFolder", placeholder: "spellbook" },
					},
					{
						name: "Create word list folder",
						desc: "Create the folder with a random.md starter file.",
						visible: () => this.plugin.getSpellbookFolder() === null,
						action: () => {
							void this.plugin.createWordFolder();
						},
					},
					{
						name: "Folder missing",
						desc: `"${this.plugin.getSpellbookFolderPath()}" does not exist in this vault yet. Create it or point the setting at an existing folder of word lists.`,
						visible: () => this.plugin.getSpellbookFolder() === null,
					},
				],
			},
			{
				type: "group",
				heading: "Sync trigger",
				items: [
					{
						name: "Sync now",
						desc: "Run a sync immediately.",
						action: () => {
							void this.plugin.syncNow("manual", this.plugin.getDefaultDirection());
						},
					},
					{
						name: "Sync behavior",
						desc: "Choose how automatic syncs reconcile words. Bi-directional also captures dictionary-only words into random.md.",
						control: {
							type: "dropdown",
							key: "syncBehavior",
							options: {
								bidirectional: "Bi-directional merge (default)",
								"authoritative-add-only": "Folder → dictionary (add-only)",
							},
						},
					},
					{
						name: "On vault open",
						desc: "Run a sync when the vault opens.",
						control: { type: "toggle", key: "syncOnOpen" },
					},
					{
						name: "Interval (minutes)",
						desc: "Set to 0 to disable scheduled syncs.",
						control: { type: "number", key: "syncIntervalMinutes", placeholder: "0", min: 0 },
					},
				],
			},
			{
				type: "group",
				heading: "One-way actions",
				items: [
					{
						name: "Careful with the first one",
						desc: "Overwriting the dictionary removes words the folder does not contain. Capturing into random.md never removes anything.",
					},
					oneWayAction(
						"Overwrite dictionary from folder",
						"The dictionary becomes exactly the words in the folder; words the folder lacks are removed from the dictionary. An empty folder clears the dictionary.",
						"authoritative-to-local",
					),
					oneWayAction(
						"Capture dictionary words into random.md",
						"Appends words that exist only in the spell check dictionary to random.md. Nothing is removed or reordered.",
						"local-to-authoritative",
					),
				],
			},
			{
				type: "group",
				heading: "Unused-word audit",
				items: [
					{
						name: "Audit unused words",
						desc: `Scan the vault and write ${this.plugin.getFolderPath("audit.md")}: dictionary words that appear in no note outside the spellbook folder, split into prunable and protected-by-curated-files.`,
						action: () => {
							void this.plugin.runUnusedWordAudit();
						},
					},
					{
						name: "Prune unused words",
						desc: "Remove prunable unused words from the spell check dictionary and from random.md. A confirmation dialog lists the words first; curated files are never touched.",
						action: () => {
							void this.plugin.pruneUnusedWords();
						},
					},
				],
			},
			{
				type: "group",
				heading: "Status",
				items: [
					{
						name: "Status summary",
						desc: "Copyable summary of current sync status and build info.",
						searchable: false,
						render: (setting) => {
							setting.setName("Status summary").setDesc("Copyable summary of current sync status and build info.");
							const statusArea = setting.controlEl.createEl("textarea", { cls: "spellbook-status" });
							statusArea.value = this.buildStatusText();
							statusArea.rows = 13;
							statusArea.readOnly = true;
							this.statusArea = statusArea;
							this.startRefreshTimer();
							return () => {
								this.statusArea = null;
								this.clearRefreshTimer();
							};
						},
					},
					{
						name: "Host dictionary file path",
						desc: status.dictionaryPath ?? (status.dictionaryPathError ?? "Unavailable"),
						render: (setting) => {
							const current = this.plugin.settings;
							const desc = current.dictionaryPath ?? (current.dictionaryPathError ?? "Unavailable");
							setting.setName("Host dictionary file path").setDesc(desc);
							if (current.dictionaryPath) {
								setting.addExtraButton((button) => {
									button
										.setIcon("copy")
										.setTooltip("Copy path to clipboard")
										.onClick(async () => {
											try {
												await navigator.clipboard.writeText(current.dictionaryPath ?? "");
												new Notice("Dictionary path copied.");
											} catch (error) {
												console.error("[spellbook] Failed to copy path", error);
												new Notice("Failed to copy dictionary path.");
											}
										});
								});
							}
						},
					},
				],
			},
		];
	}

	// Route declarative control writes through the plugin's update methods so
	// validation, rescheduling, and persistence stay in one place.
	async setControlValue(key: string, value: unknown): Promise<void> {
		switch (key) {
			case "spellbookFolder": {
				const normalized = normalizePath(typeof value === "string" ? value.trim() : "");
				await this.plugin.updateSettings({ spellbookFolder: normalized });
				return;
			}
			case "syncBehavior":
				await this.plugin.updateSyncBehavior(value as SyncBehavior);
				return;
			case "syncOnOpen":
				await this.plugin.updateSyncOnOpen(Boolean(value));
				return;
			case "syncIntervalMinutes": {
				const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
				await this.plugin.updateSyncInterval(Number.isFinite(parsed) ? parsed : 0);
				return;
			}
			default: {
				const partial: Partial<SpellbookSettings> & Record<string, unknown> = {};
				partial[key] = value;
				await this.plugin.updateSettings(partial);
			}
		}
	}

	getControlValue(key: string): unknown {
		const values: Record<string, unknown> = { ...this.plugin.settings };
		return values[key];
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

	private startRefreshTimer(): void {
		if (this.refreshTimerId !== null) {
			return;
		}
		this.refreshTimerId = window.setInterval(() => {
			if (this.statusArea) {
				this.statusArea.value = this.buildStatusText();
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
