import { Editor, Menu, Modal, Notice, Plugin, TFile, TFolder, normalizePath } from "obsidian";
import * as electron from "electron";
import * as os from "os";
import { DEFAULT_SETTINGS, SpellbookSettings, SpellbookSettingTab, SyncBehavior } from "./settings";
import { appendWords, extractLineWordsFromNote, removeWordLines } from "./utils/dictionary";
import { resolveDictionaryPath, resolveUserDataPath } from "./utils/dictionary-path";

type SyncTrigger = "manual" | "command" | "vault-open" | "interval";
export const DEFAULT_SPELLBOOK_FOLDER = "spellbook";
const RANDOM_FILE_NAME = "random.md";
const AUDIT_FILE_NAME = "audit.md";
const RANDOM_FILE_HEADER = "%% Managed by Spellbook: newly added words are appended here. Move them into curated word files whenever you like; everything in this folder feeds the dictionary. %%\n";
export type SyncDirection = "bidirectional" | "authoritative-to-local" | "local-to-authoritative" | "authoritative-add-only";

declare const __PLUGIN_VERSION__: string;
declare const __GIT_HASH__: string;

type SpellCheckerSession = {
	listWordsInSpellCheckerDictionary?: (...args: unknown[]) => Promise<string[]>;
	listWordsFromSpellCheckerDictionary?: (...args: unknown[]) => Promise<string[]>;
	addWordToSpellCheckerDictionary?: (word: string) => boolean;
	removeWordFromSpellCheckerDictionary?: (word: string) => boolean;
}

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

export interface AuditReport {
	checkedCount: number;
	unused: string[];
	prunable: string[];
	protected: string[];
}

export default class SpellbookPlugin extends Plugin {
	settings: SpellbookSettings;
	private syncInProgress = false;
	private syncIntervalId: number | null = null;
	private settingsTab: SpellbookSettingTab | null = null;
	private nextSyncAt: number | null = null;
	private legacyNotePath = "";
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
			name: "Add selection or word under cursor to word list and dictionary",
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

		this.addCommand({
			id: "prune-unused-words",
			name: "Prune unused dictionary words (removes from dictionary and random.md)",
			callback: () => {
				void this.pruneUnusedWords();
			},
		});

		this.registerEvent(this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
			const candidate = this.getCandidateFromEditor(editor);
			if (!candidate) {
				return;
			}
			menu.addItem((item) => {
				item
					.setTitle(`Add "${candidate}" to Spellbook and dictionary`)
					.setIcon("spell-check")
					.onClick(() => {
						void this.addWordFromCandidate(candidate);
					});
			});
		}));

		this.app.workspace.onLayoutReady(() => {
			if (this.legacyNotePath) {
				new Notice(`Spellbook now syncs every word file in its folder (${this.getSpellbookFolderPath()}/) — move your old source note in there if you have not already.`);
			}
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
		const stored = await this.loadData() as Partial<SpellbookSettings> & {
			authoritativeNotePath?: unknown;
			auditReportPath?: unknown;
		} | null;
		this.legacyNotePath = typeof stored?.authoritativeNotePath === "string"
			? stored.authoritativeNotePath.trim()
			: "";
		// Retire settings that the folder model replaced.
		const { authoritativeNotePath, auditReportPath, ...persisted } = stored ?? {};
		this.settings = Object.assign({}, DEFAULT_SETTINGS, persisted);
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
			const { words } = await this.collectFolderWords();
			await this.updateSettings({ lastSourceWordCount: words.length });
		} catch (error) {
			console.error("[spellbook] Failed to read spellbook folder", error);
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
			const { sourceWords, hostWords, addedCount, removedCount, capturedCount, warning } = await this.performSync(direction);
			await this.updateSettings({
				lastSyncTime: new Date().toISOString(),
				lastSyncStatus: "idle",
				lastSyncError: null,
				lastSourceWordCount: sourceWords.length,
				lastHostWordCount: hostWords.length + addedCount - removedCount,
				lastAddedWordCount: addedCount,
				hostDictionaryError: null,
			});

			if (trigger === "manual" || trigger === "command") {
				const parts = [`added ${addedCount} to the dictionary`];
				if (removedCount > 0) {
					parts.push(`removed ${removedCount} from the dictionary`);
				}
				if (capturedCount > 0) {
					parts.push(`captured ${capturedCount} into ${RANDOM_FILE_NAME}`);
				}
				new Notice(`Spellbook sync complete (${direction}): ${parts.join(", ")}.`);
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

		// os/process are typed through narrow local interfaces so the status
		// summary stays type-safe without ambient @types/node declarations.
		const osInfo = os as unknown as {
			platform?: () => string;
			arch?: () => string;
			release?: () => string;
			version?: () => string;
		};
		let platform = "unknown";
		let arch = "unknown";
		let osVersion = "unknown";
		try {
			platform = osInfo.platform?.() ?? platform;
			arch = osInfo.arch?.() ?? arch;
			osVersion = osInfo.version?.() ?? osInfo.release?.() ?? osVersion;
		} catch {
			// Ignore OS lookup failures.
		}

		const nodeProcess = (window as unknown as { process?: { versions?: Record<string, string | undefined> } }).process;
		const versions: Record<string, string | undefined> = nodeProcess?.versions ?? {};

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
		const folderPath = this.getSpellbookFolderPath();
		if (!this.getSpellbookFolder()) {
			throw new Error(`Spellbook folder "${folderPath}" does not exist. Create it in settings.`);
		}

		const { words: sourceWords } = await this.collectFolderWords();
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
		const sourceLower = new Set(sourceWords.map((word) => word.trim().toLowerCase()));

		// Folder files are the source of truth and are never rewritten.
		// Dictionary-only words are captured into random.md (append-only).
		const wordsToAdd = direction === "local-to-authoritative"
			? []
			: sourceWords.filter((word) => !hostSet.has(word.trim()));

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
		let warning: string | null = null;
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

		let capturedCount = 0;
		if (direction === "bidirectional" || direction === "local-to-authoritative") {
			const seen = new Set<string>();
			const capture: string[] = [];
			for (const word of hostWords) {
				const trimmed = word.trim();
				const lower = trimmed.toLowerCase();
				if (!trimmed || sourceLower.has(lower) || seen.has(lower)) {
					continue;
				}
				seen.add(lower);
				capture.push(trimmed);
			}
			capturedCount = await this.appendWordsToRandomFile(capture);
		}

		return {
			sourceWords,
			hostWords,
			addedCount,
			removedCount,
			capturedCount,
			warning,
		};
	}

	getSpellbookFolderPath(): string {
		const configured = this.settings.spellbookFolder?.trim();
		return normalizePath(configured || DEFAULT_SPELLBOOK_FOLDER);
	}

	getFolderPath(fileName: string): string {
		const folder = this.getSpellbookFolderPath();
		return folder ? `${folder}/${fileName}` : fileName;
	}

	getSpellbookFolder(): TFolder | null {
		const file = this.app.vault.getAbstractFileByPath(this.getSpellbookFolderPath());
		return file instanceof TFolder ? file : null;
	}

	// Every .md file in the spellbook folder except the generated audit.md.
	getWordFiles(): TFile[] {
		const folderPath = this.getSpellbookFolderPath();
		const auditPath = this.getFolderPath(AUDIT_FILE_NAME).toLowerCase();
		return this.app.vault.getMarkdownFiles().filter((file) =>
			(file.path === folderPath || file.path.startsWith(`${folderPath}/`))
			&& file.path.toLowerCase() !== auditPath
		);
	}

	private async collectFolderWords() {
		const randomPath = this.getFolderPath(RANDOM_FILE_NAME).toLowerCase();
		const words: string[] = [];
		const curatedLower = new Set<string>();
		for (const file of this.getWordFiles()) {
			const text = await this.app.vault.cachedRead(file);
			const fileWords = extractLineWordsFromNote(text);
			words.push(...fileWords);
			if (file.path.toLowerCase() !== randomPath) {
				for (const word of fileWords) {
					curatedLower.add(word.toLowerCase());
				}
			}
		}
		return { words, curatedLower };
	}

	async createWordFolder(): Promise<void> {
		const file = await this.ensureRandomFile();
		await this.refreshDictionaryStatus();
		new Notice(`Spellbook: folder ${this.getSpellbookFolderPath()}/ is ready (${file.path} created if it was missing).`);
	}

	private async ensureRandomFile(): Promise<TFile> {
		let folder = this.getSpellbookFolder();
		if (!folder) {
			await this.app.vault.createFolder(this.getSpellbookFolderPath());
			const created = this.app.vault.getAbstractFileByPath(this.getSpellbookFolderPath());
			if (!(created instanceof TFolder)) {
				throw new Error(`Could not create folder ${this.getSpellbookFolderPath()}.`);
			}
			folder = created;
		}

		const path = this.getFolderPath(RANDOM_FILE_NAME);
		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) {
			return existing;
		}
		return await this.app.vault.create(path, RANDOM_FILE_HEADER);
	}

	// The only word-list file the plugin ever writes; strictly append-only.
	private async appendWordsToRandomFile(newWords: string[]): Promise<number> {
		if (newWords.length === 0) {
			return 0;
		}
		const file = await this.ensureRandomFile();
		await this.app.vault.process(file, (content) => appendWords(content, newWords));
		return newWords.length;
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
			.replace(/^["'`(\\[<]+/, "")
			.replace(/["'`)\]>.,;:!?]+$/, "");
		return candidate || null;
	}

	async addWordFromCandidate(candidate: string | null): Promise<void> {
		if (!candidate) {
			new Notice("Spellbook: no word found in the selection.");
			return;
		}

		let addedToRandomFile = false;
		let addedToDictionary = false;
		try {
			const { words } = await this.collectFolderWords();
			const lower = candidate.toLowerCase();
			if (!words.some((word) => word.toLowerCase() === lower)) {
				addedToRandomFile = (await this.appendWordsToRandomFile([candidate])) > 0;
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

		if (addedToRandomFile || addedToDictionary) {
			const places = [
				addedToRandomFile ? "random.md" : null,
				addedToDictionary ? "the dictionary" : null,
			].filter((place): place is string => place !== null);
			new Notice(`Spellbook: added "${candidate}" to ${places.join(" and ")}.`);
		} else {
			new Notice(`Spellbook: "${candidate}" is already in the dictionary.`);
		}
	}

	private async buildAuditReport(): Promise<AuditReport> {
		const hostWords = await this.listHostDictionaryWords();
		const folderPath = this.getSpellbookFolderPath();
		const { curatedLower } = await this.collectFolderWords();

		const usedTokens = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			// Word-list files in the spellbook folder are lists, not prose:
			// living in one does not count as "using" a word.
			if (file.path === folderPath || file.path.startsWith(`${folderPath}/`)) {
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
		const protectedWords = unused.filter((word) => curatedLower.has(word.toLowerCase()));
		const prunable = unused.filter((word) => !curatedLower.has(word.toLowerCase()));

		return { checkedCount: checked.length, unused, prunable, protected: protectedWords };
	}

	private buildAuditContent(report: AuditReport): string {
		const lines = [
			"# Spellbook audit",
			"",
			`- Generated: ${new Date().toLocaleString()}`,
			`- Dictionary words checked: ${report.checkedCount}`,
			`- Unused words: ${report.unused.length}`,
			`- Prunable: ${report.prunable.length}`,
			`- Protected by curated word files: ${report.protected.length}`,
			"",
			`Words below are in the spell check dictionary but appear nowhere in this vault outside the \`${this.getSpellbookFolderPath()}/\` folder. The command **Prune unused dictionary words** removes the prunable ones from the dictionary and from \`${RANDOM_FILE_NAME}\`; curated word files are never touched.`,
			"",
			"## Prunable words",
			"",
			report.prunable.length > 0 ? report.prunable.map((word) => `- ${word}`).join("\n") : "None.",
			"",
			"## Protected by curated word files",
			"",
			report.protected.length > 0
				? `Kept because they live in curated word files (not \`${RANDOM_FILE_NAME}\`):\n\n${report.protected.map((word) => `- ${word}`).join("\n")}`
				: "None.",
		];
		return `${lines.join("\n")}\n`;
	}

	private async writeAuditFile(content: string): Promise<void> {
		const reportPath = this.getFolderPath(AUDIT_FILE_NAME);
		const existing = this.app.vault.getAbstractFileByPath(reportPath);
		if (existing instanceof TFile) {
			await this.app.vault.modify(existing, content);
		} else {
			await this.app.vault.create(reportPath, content);
		}
	}

	async runUnusedWordAudit(): Promise<void> {
		let report: AuditReport;
		try {
			report = await this.buildAuditReport();
		} catch (error) {
			console.error("[spellbook] Audit failed to list dictionary words", error);
			new Notice("Spellbook: audit failed, the spell checker word list is unavailable.");
			return;
		}

		try {
			await this.writeAuditFile(this.buildAuditContent(report));
		} catch (error) {
			console.error("[spellbook] Failed to write audit report", error);
			new Notice(`Spellbook: audit failed, could not write ${this.getFolderPath(AUDIT_FILE_NAME)}.`);
			return;
		}

		new Notice(report.unused.length === 0
			? "Spellbook audit: no unused dictionary words."
			: `Spellbook audit: ${report.unused.length} unused word${report.unused.length === 1 ? "" : "s"} (${report.prunable.length} prunable) \u2192 ${this.getFolderPath(AUDIT_FILE_NAME)}`);
	}

	async pruneUnusedWords(): Promise<void> {
		let report: AuditReport;
		try {
			report = await this.buildAuditReport();
		} catch (error) {
			console.error("[spellbook] Prune scan failed to list dictionary words", error);
			new Notice("Spellbook: prune scan failed, the spell checker word list is unavailable.");
			return;
		}

		if (report.prunable.length === 0) {
			new Notice("Spellbook prune: nothing to prune (no unused words outside curated files).");
			return;
		}

		new PruneConfirmationModal(this.app, report.prunable, () => {
			void this.executePrune(report.prunable);
		}).open();
	}

	// Deletes from the spell checker dictionary and from random.md only;
	// curated word files are never modified.
	async executePrune(words: string[]): Promise<void> {
		const report = await this.buildAuditReport();
		const stillPrunable = new Set(report.prunable);
		const targets = [...new Set(words.map((word) => word.trim()).filter((word) => stillPrunable.has(word)))];

		const session = this.getSpellCheckerSession();
		const removeFunction = session?.removeWordFromSpellCheckerDictionary;
		if (!session || typeof removeFunction !== "function") {
			new Notice("Spellbook: prune failed, the spell checker removal API is unavailable.");
			return;
		}

		let removedCount = 0;
		for (const word of targets) {
			try {
				const removed = removeFunction.call(session, word);
				if (removed) {
					removedCount += 1;
				}
			} catch (error) {
				console.error("[spellbook] Failed to remove word", word, error);
			}
		}

		const lowerTargets = new Set(targets.map((word) => word.toLowerCase()));
		const randomFile = await this.ensureRandomFile();
		await this.app.vault.process(randomFile, (content) => removeWordLines(content, lowerTargets));

		const lines = [
			"# Spellbook audit",
			"",
			`- Pruned: ${new Date().toLocaleString()}`,
			`- Words removed from dictionary: ${removedCount}`,
			`- Also removed from ${RANDOM_FILE_NAME}: ${lowerTargets.size}`,
			"",
			`To undo: paste the words below into \`${RANDOM_FILE_NAME}\` (or any file in \`${this.getSpellbookFolderPath()}/\`) and run a Spellbook sync.`,
			"",
			"## Pruned words",
			"",
			targets.length > 0 ? targets.map((word) => `- ${word}`).join("\n") : "None.",
		];
		try {
			await this.writeAuditFile(`${lines.join("\n")}\n`);
		} catch (error) {
			console.error("[spellbook] Failed to write prune report", error);
		}

		await this.refreshDictionaryStatus();
		new Notice(`Spellbook prune: removed ${removedCount} word${removedCount === 1 ? "" : "s"} from the dictionary and ${RANDOM_FILE_NAME}.`);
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

class PruneConfirmationModal extends Modal {
	private readonly words: string[];
	private readonly onConfirm: () => void;

	constructor(app: Plugin["app"], words: string[], onConfirm: () => void) {
		super(app);
		this.words = words;
		this.onConfirm = onConfirm;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();

		contentEl.createEl("h2", { text: "Prune unused dictionary words?" });
		contentEl.createEl("p", {
			text: `This removes ${this.words.length} word${this.words.length === 1 ? "" : "s"} from the spell check dictionary and from ${RANDOM_FILE_NAME}. Words that live in curated word files are never touched.`,
		});
		contentEl.createEl("p", {
			text: "Removal cannot be undone by a sync: the words are listed in the audit note afterwards, so you can paste them back if you change your mind.",
		});

		const sampleSize = 25;
		const sample = this.words.slice(0, sampleSize);
		contentEl.createEl("p", { text: `Words to remove${this.words.length > sampleSize ? ` (first ${sampleSize} of ${this.words.length})` : ""}:` });
		contentEl.createEl("pre", { text: sample.join(", ") });

		const buttonRow = contentEl.createDiv({ cls: "spellbook-modal-buttons" });
		const cancelButton = buttonRow.createEl("button", { text: "Cancel" });
		cancelButton.onclick = () => this.close();

		const pruneButton = buttonRow.createEl("button", { text: `Prune ${this.words.length} words`, cls: "mod-warning" });
		pruneButton.onclick = () => {
			this.close();
			this.onConfirm();
		};
	}

	onClose() {
		this.contentEl.empty();
	}
}
