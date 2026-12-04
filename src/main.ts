import { Editor, MarkdownView, Menu, Notice, Plugin, TFile, normalizePath } from "obsidian";
import * as electron from "electron";
import * as os from "os";
import { DEFAULT_SETTINGS, SpellbookSettings, SpellbookSettingTab, SyncBehavior } from "./settings";
import { buildAuthoritativeNoteContent, extractLineWordsFromNote } from "./utils/dictionary";
import { resolveDictionaryPath, resolveUserDataPath } from "./utils/dictionary-path";

type SyncTrigger = "manual" | "command" | "vault-open" | "interval" | "note-change";
const NOTE_CHANGE_SYNC_DEBOUNCE_MS = 1500;
const DEFAULT_AUDIT_REPORT_PATH = "Spellbook Audit.md";
export type SyncDirection = "bidirectional" | "authoritative-to-local" | "local-to-authoritative" | "authoritative-add-only";

declare const __PLUGIN_VERSION__: string;
declare const __GIT_HASH__: string;

type SpellCheckerSession = {
	listWordsInSpellCheckerDictionary?: (...args: unknown[]) => Promise<string[]>;
	listWordsFromSpellCheckerDictionary?: (...args: unknown[]) => Promise<string[]>;
	addWordToSpellCheckerDictionary?: (word: string) => boolean;
	removeWordFromSpellCheckerDictionary?: (word: string) => boolean;
};

type ElectronCompat = typeof import("electron") & {
	remote?: {
		session?: {
			defaultSession?: SpellCheckerSession;
		};
		getCurrentWebContents?: () => { session: SpellCheckerSession };
	};
	session?: {
		defaultSession?: SpellCheckerSession;
	};
};

export default class SpellbookPlugin extends Plugin {
	settings: SpellbookSettings;
	private syncInProgress = false;
	private syncIntervalId: number | null = null;
	private noteChangeTimerId: number | null = null;
	private settingsTab: SpellbookSettingTab | null = null;
	private nextSyncAt: number | null = null;
	readonly buildInfo = {
		version: typeof __PLUGIN_VERSION__ !== "undefined" ? __PLUGIN_VERSION__ : "unknown",
		gitHash: typeof __GIT_HASH__ !== "undefined" ? __GIT_HASH__ : "unknown",
	};
	private cachedEnvInfo: {
		obsidianVersion: string;
		platform: string;
		arch: string;
		osVersion: string;
		electronVersion: string;
		chromeVersion: string;
		nodeVersion: string;
	} | null = null;

	async onload() {
		await this.loadSettings();

		this.settingsTab = new SpellbookSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);

		this.addCommand({
			id: "sync-now",
			name: "Sync dictionary now",
			callback: () => {
				void this.syncNow("command", this.getDefaultDirection());
			},
		});

		this.addCommand({
			id: "add-selection",
			name: "Add selection or word under cursor to dictionary",
			editorCallback: (editor: Editor) => {
				void this.addWordFromCandidate(this.getCandidateFromEditor(editor));
			},
		});

		this.addCommand({
			id: "audit-unused-words",
			name: "Audit unused dictionary words (write report note)",
			callback: () => {
				void this.runUnusedWordAudit();
			},
		});

		this.registerEvent(this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
			const candidate = this.getCandidateFromEditor(editor);
			if (!candidate) {
				return;
			}
			menu.addItem((item) => {
				item
					.setTitle(`Add "${candidate}" to dictionary`)
					.setIcon("spell-check")
					.onClick(() => {
						void this.addWordFromCandidate(candidate);
					});
			});
		}));

		this.registerEvent(this.app.vault.on("modify", (file) => {
			if (!this.settings.syncOnNoteChange || this.syncInProgress || !(file instanceof TFile)) {
				return;
			}
			const sourcePath = normalizePath(this.settings.authoritativeNotePath.trim());
			if (!sourcePath || file.path !== sourcePath) {
				return;
			}
			if (this.noteChangeTimerId !== null) {
				window.clearTimeout(this.noteChangeTimerId);
			}
			this.noteChangeTimerId = window.setTimeout(() => {
				this.noteChangeTimerId = null;
				void this.syncNow("note-change", this.getDefaultDirection());
			}, NOTE_CHANGE_SYNC_DEBOUNCE_MS);
		}));

		this.register(() => {
			if (this.noteChangeTimerId !== null) {
				window.clearTimeout(this.noteChangeTimerId);
				this.noteChangeTimerId = null;
			}
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.settings.syncOnOpen) {
				void this.syncNow("vault-open", this.getDefaultDirection());
			}
			void this.refreshDictionaryStatus();
		});

		await this.refreshDictionaryStatus();
		this.scheduleSync();
	}

	onunload() {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}
	}

	async loadSettings() {
		const stored = await this.loadData() as Partial<SpellbookSettings>;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, stored);
	}

	async saveSettings() {
		const persisted = this.stripVolatileSettings(this.settings);
		await this.saveData(persisted);
	}

	async updateSettings(partial: Partial<SpellbookSettings>) {
		this.settings = Object.assign({}, this.settings, partial);
		await this.saveSettings();
		this.settingsTab?.refresh();
	}

	private stripVolatileSettings(settings: SpellbookSettings): SpellbookSettings {
		return {
			...settings,
			dictionaryPath: null,
			dictionaryPathError: null,
			hostDictionaryError: null,
		};
	}

	async updateSyncBehavior(behavior: SyncBehavior) {
		await this.updateSettings({ syncBehavior: behavior });
		this.settingsTab?.refresh();
	}

	async updateSyncOnOpen(enabled: boolean) {
		await this.updateSettings({ syncOnOpen: enabled });
		this.settingsTab?.refresh();
	}

	async updateSyncInterval(minutes: number) {
		await this.updateSettings({ syncIntervalMinutes: minutes });
		this.scheduleSync();
		this.settingsTab?.refresh();
	}

	private scheduleSync() {
		if (this.syncIntervalId !== null) {
			window.clearInterval(this.syncIntervalId);
			this.syncIntervalId = null;
		}

		if (this.settings.syncIntervalMinutes <= 0) {
			this.nextSyncAt = null;
			return;
		}

		const intervalMinutes = Math.max(1, Math.floor(this.settings.syncIntervalMinutes));
		const intervalMs = intervalMinutes * 60 * 1000;
		this.nextSyncAt = Date.now() + intervalMs;
		this.syncIntervalId = window.setInterval(() => {
			this.nextSyncAt = Date.now() + intervalMs;
			void this.syncNow("interval", this.getDefaultDirection());
		}, intervalMs);
		this.registerInterval(this.syncIntervalId);
	}

	async refreshDictionaryStatus() {
		const dictionaryPath = await resolveDictionaryPath(resolveUserDataPath());
		await this.updateSettings({
			dictionaryPath: dictionaryPath?.path ?? null,
			dictionaryPathError: dictionaryPath?.error ?? null,
		});

		try {
			const sourceFile = this.getSourceFile();
			if (sourceFile) {
				const content = await this.app.vault.read(sourceFile);
				const sourceWords = extractLineWordsFromNote(content);
				await this.updateSettings({ lastSourceWordCount: sourceWords.length });
			} else {
				await this.updateSettings({ lastSourceWordCount: 0 });
			}
		} catch (error) {
			console.error("[spellbook] Failed to read source note", error);
			await this.updateSettings({ lastSourceWordCount: 0 });
		}

		try {
			const hostWords = await this.listHostDictionaryWords();
			await this.updateSettings({
				lastHostWordCount: hostWords.length,
				hostDictionaryError: null,
			});
		} catch (error) {
			await this.updateSettings({
				lastHostWordCount: 0,
				hostDictionaryError: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async syncNow(trigger: SyncTrigger, direction: SyncDirection) {
		if (this.syncInProgress) {
			if (trigger === "manual" || trigger === "command") {
				new Notice("Dictionary sync is already running.");
			}
			return;
		}

		this.syncInProgress = true;
		await this.updateSettings({
			lastSyncStatus: "syncing",
			lastSyncError: null,
		});

		try {
			const { sourceWords, hostWords, addedCount, removedCount, warning } = await this.performSync(direction);
			await this.updateSettings({
				lastSyncTime: new Date().toISOString(),
				lastSyncStatus: "idle",
				lastSyncError: null,
				lastSourceWordCount: sourceWords.length,
				lastHostWordCount: hostWords.length + addedCount,
				lastAddedWordCount: addedCount,
				hostDictionaryError: null,
			});

			if (trigger === "manual" || trigger === "command") {
				const parts = [`Added ${addedCount} word${addedCount === 1 ? "" : "s"}`];
				if (removedCount > 0) {
					parts.push(`removed ${removedCount}`);
				}
				const notice = `Dictionary sync complete (${direction}). ${parts.join(", ")}.`;
				new Notice(notice);
				if (warning) {
					new Notice(warning);
				}
			}

		} catch (error) {
			await this.updateSettings({
				lastSyncTime: new Date().toISOString(),
				lastSyncStatus: "error",
				lastSyncError: error instanceof Error ? error.message : String(error),
			});

			console.error("[spellbook] Sync failed", error);

			if (trigger === "manual" || trigger === "command") {
				new Notice("Dictionary sync failed. Check settings for details.");
			}
		} finally {
			this.syncInProgress = false;
			if (this.settings.syncIntervalMinutes > 0 && this.nextSyncAt === null) {
				const intervalMinutes = Math.max(1, Math.floor(this.settings.syncIntervalMinutes));
				this.nextSyncAt = Date.now() + intervalMinutes * 60 * 1000;
			}
			this.settingsTab?.refresh();
		}
	}

	getNextSyncAt(): number | null {
		return this.settings.syncIntervalMinutes > 0 ? this.nextSyncAt : null;
	}

	getDefaultDirection(): SyncDirection {
		return this.settings.syncBehavior === "authoritative-add-only"
			? "authoritative-add-only"
			: "bidirectional";
	}

	getEnvironmentInfo() {
		if (this.cachedEnvInfo) {
			return this.cachedEnvInfo;
		}

		const obsidianVersion =
			(this.app as unknown as { version?: string; getVersion?: () => string })?.version
			?? (this.app as unknown as { getVersion?: () => string })?.getVersion?.()
			?? "unknown";

		let platform = "unknown";
		let arch = "unknown";
		let osVersion = "unknown";
		try {
			platform = os.platform?.() ?? platform;
			arch = os.arch?.() ?? arch;
			osVersion = (os as unknown as { version?: () => string }).version?.()
				?? os.release?.()
				?? osVersion;
		} catch {
			// Ignore OS lookup failures.
		}

		const versions = (typeof process !== "undefined" && process.versions)
			? process.versions
			: ({} as NodeJS.ProcessVersions);

		this.cachedEnvInfo = {
			obsidianVersion,
			platform: platform || "unknown",
			arch: arch || "unknown",
			osVersion: osVersion || "unknown",
			electronVersion: versions.electron ?? "unknown",
			chromeVersion: versions.chrome ?? "unknown",
			nodeVersion: versions.node ?? "unknown",
		};
		return this.cachedEnvInfo;
	}

	private async performSync(direction: SyncDirection) {
		const sourceFile = this.getSourceFile();
		if (!sourceFile) {
			throw new Error("Authoritative source note is not set or could not be found.");
		}

		const content = await this.app.vault.read(sourceFile);
		const sourceWords = extractLineWordsFromNote(content);
		const session = this.getSpellCheckerSession();
		const listFunction = session?.listWordsInSpellCheckerDictionary ?? session?.listWordsFromSpellCheckerDictionary;
		const addFunction = session?.addWordToSpellCheckerDictionary;
		const removeFunction = session?.removeWordFromSpellCheckerDictionary;
		if (!session || typeof listFunction !== "function" || typeof addFunction !== "function") {
			throw new Error("Spellchecker API is unavailable in this Obsidian environment.");
		}

		const hostWords = await this.listHostDictionaryWords(session, listFunction);
		const hostSet = new Set(hostWords.map((word) => word.trim()));
		const sourceSet = new Set(sourceWords.map((word) => word.trim()));
		const mergeUnique = (words: string[]) => {
			const map = new Map<string, string>();
			for (const word of words) {
				const trimmed = word.trim();
				if (!trimmed) {
					continue;
				}
				if (!map.has(trimmed)) {
					map.set(trimmed, trimmed);
				}
			}
			return Array.from(map.values());
		};

		let desiredSourceWords = sourceWords;
		let desiredHostWords = hostWords;
		let warning: string | null = null;

		if (direction === "bidirectional") {
			const merged = mergeUnique([...sourceWords, ...hostWords]);
			desiredSourceWords = merged.sort((a, b) => a.localeCompare(b));
			desiredHostWords = desiredSourceWords;
		} else if (direction === "authoritative-to-local") {
			desiredSourceWords = mergeUnique(sourceWords).sort((a, b) => a.localeCompare(b));
			desiredHostWords = desiredSourceWords;
		} else if (direction === "authoritative-add-only") {
			desiredSourceWords = mergeUnique(sourceWords).sort((a, b) => a.localeCompare(b));
			desiredHostWords = desiredSourceWords;
		} else {
			desiredSourceWords = mergeUnique(hostWords).sort((a, b) => a.localeCompare(b));
			desiredHostWords = hostWords;
		}

		const wordsToAdd = desiredHostWords.filter((word) => !hostSet.has(word.trim()));

		let addedCount = 0;
		for (const word of wordsToAdd) {
			try {
				const added = addFunction.call(session, word);
				if (added) {
					addedCount += 1;
				}
			} catch (error) {
				console.error("[spellbook] Failed to add word", word, error);
			}
		}

		let removedCount = 0;
		if (direction === "authoritative-to-local") {
			const extras = hostWords.filter((word) => !sourceSet.has(word.trim()));
			if (extras.length > 0) {
				if (typeof removeFunction === "function") {
					for (const word of extras) {
						try {
							const removed = removeFunction.call(session, word);
							if (removed) {
								removedCount += 1;
							}
						} catch (error) {
							console.error("[spellbook] Failed to remove word", word, error);
						}
					}
				} else {
					warning = "Host dictionary removal API unavailable; extra words were not removed.";
				}
			}
		}

		if (direction === "bidirectional" || direction === "local-to-authoritative") {
			const updatedContent = buildAuthoritativeNoteContent(desiredSourceWords, content);
			if (updatedContent !== content) {
				const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (activeView?.file?.path === sourceFile.path) {
					activeView.editor.setValue(updatedContent);
				} else {
					await this.app.vault.process(sourceFile, () => updatedContent);
				}
			}
		}

		return {
			sourceWords: desiredSourceWords,
			hostWords,
			addedCount,
			removedCount,
			warning,
		};
	}

	private getSourceFile(): TFile | null {
		const path = normalizePath(this.settings.authoritativeNotePath.trim());
		if (!path) {
			return null;
		}

		const file = this.app.vault.getAbstractFileByPath(path);
		return file instanceof TFile ? file : null;
	}

	private getCandidateFromEditor(editor: Editor): string | null {
		const selection = editor.getSelection()?.trim() ?? "";
		let raw = selection;
		if (!raw) {
			const cursor = editor.getCursor();
			const line = editor.getLine(cursor.line) ?? "";
			const before = line.slice(0, cursor.ch).match(/[^\s"'`()[\]{},.;:!?]+$/)?.[0] ?? "";
			const after = line.slice(cursor.ch).match(/^[^\s"'`()[\]{},.;:!?]+/)?.[0] ?? "";
			raw = before + after;
		}
		const firstToken = raw.split(/\s+/)[0] ?? "";
		const candidate = firstToken
			.replace(/^["'`(\\[\{<]+/, "")
			.replace(/["'`)\]\}>.,;:!?]+$/, "");
		return candidate || null;
	}

	private async addWordFromCandidate(candidate: string | null): Promise<void> {
		if (!candidate) {
			new Notice("Spellbook: no word found in the selection.");
			return;
		}

		const sourceFile = this.getSourceFile();
		if (!sourceFile) {
			new Notice("Spellbook: set the source note in settings first.");
			return;
		}

		let addedToNote = false;
		let addedToDictionary = false;
		try {
			const content = await this.app.vault.read(sourceFile);
			const words = extractLineWordsFromNote(content);
			const lower = candidate.toLowerCase();
			if (!words.some((word) => word.toLowerCase() === lower)) {
				await this.app.vault.process(
					sourceFile,
					() => buildAuthoritativeNoteContent([...words, candidate], content)
				);
				addedToNote = true;
			}

			const session = this.getSpellCheckerSession();
			const addFunction = session?.addWordToSpellCheckerDictionary;
			if (session && typeof addFunction === "function") {
				addedToDictionary = addFunction.call(session, candidate) === true;
			}

			await this.refreshDictionaryStatus();
		} catch (error) {
			console.error("[spellbook] Failed to add word from editor", error);
			new Notice("Spellbook: failed to add the word. Check the console for details.");
			return;
		}

		if (addedToNote || addedToDictionary) {
			const places = [
				addedToNote ? "note" : null,
				addedToDictionary ? "dictionary" : null,
			].filter((place): place is string => place !== null);
			new Notice(`Spellbook: added "${candidate}" to the ${places.join(" and ")}.`);
		} else {
			new Notice(`Spellbook: "${candidate}" is already in the dictionary.`);
		}
	}

	private getAuditReportPath(): string {
		const configured = (this.settings.auditReportPath ?? "").trim();
		return normalizePath(configured || DEFAULT_AUDIT_REPORT_PATH);
	}

	async runUnusedWordAudit(): Promise<void> {
		const reportPath = this.getAuditReportPath();

		let hostWords: string[];
		try {
			hostWords = await this.listHostDictionaryWords();
		} catch (error) {
			console.error("[spellbook] Audit failed to list dictionary words", error);
			new Notice("Spellbook: audit failed, the spell checker word list is unavailable.");
			return;
		}

		const sourcePath = normalizePath(this.settings.authoritativeNotePath.trim());
		const usedTokens = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (file.path === sourcePath || file.path === reportPath) {
				continue;
			}
			const text = await this.app.vault.cachedRead(file);
			for (const token of text.toLowerCase().split(/[^\p{L}\p{N}'-]+/u)) {
				if (token) {
					usedTokens.add(token);
				}
			}
		}

		const checked = [...new Set(hostWords.map((word) => word.trim()).filter((word) => word.length > 0))];
		const unused = checked
			.filter((word) => !usedTokens.has(word.toLowerCase()))
			.sort((a, b) => a.localeCompare(b));

		const lines = [
			"# Spellbook audit",
			"",
			`- Generated: ${new Date().toLocaleString()}`,
			`- Dictionary words checked: ${checked.length}`,
			`- Unused words: ${unused.length}`,
			"",
			"Words below are in the spell check dictionary but appear nowhere else in this vault (the source note and this report are excluded).",
			"To prune: remove the words you no longer want from the source note, then run \u201cSync to local from authoritative\u201d in the Spellbook settings.",
			"",
			"## Unused words",
			"",
			unused.length > 0 ? unused.map((word) => `- ${word}`).join("\n") : "None.",
		];
		const content = `${lines.join("\n")}\n`;

		try {
			const existing = this.app.vault.getAbstractFileByPath(reportPath);
			if (existing instanceof TFile) {
				await this.app.vault.modify(existing, content);
			} else {
				await this.app.vault.create(reportPath, content);
			}
		} catch (error) {
			console.error("[spellbook] Failed to write audit report", error);
			new Notice(`Spellbook: audit failed, could not write ${reportPath}.`);
			return;
		}

		new Notice(unused.length === 0
			? "Spellbook audit: no unused dictionary words."
			: `Spellbook audit: ${unused.length} unused word${unused.length === 1 ? "" : "s"} \u2192 ${reportPath}`);
	}

	private getSpellCheckerSession() {
		try {
			const electronCompat = electron as ElectronCompat;
			if (electronCompat.session?.defaultSession) {
				return electronCompat.session.defaultSession;
			}
			if (electronCompat.remote?.session?.defaultSession) {
				return electronCompat.remote.session.defaultSession;
			}
			if (electronCompat.remote?.getCurrentWebContents) {
				return electronCompat.remote.getCurrentWebContents().session;
			}
		} catch {
			// Ignore Electron lookup failures.
		}

		return null;
	}

	private async listHostDictionaryWords(
		session = this.getSpellCheckerSession(),
		listFunction: ((...args: unknown[]) => Promise<string[]>) | undefined = session?.listWordsInSpellCheckerDictionary ?? session?.listWordsFromSpellCheckerDictionary
	) {
		if (!session || typeof listFunction !== "function") {
			throw new Error("Spellchecker word list API is unavailable.");
		}

		const words = await listFunction.call(session);
		return Array.isArray(words) ? words : [];
	}
}
