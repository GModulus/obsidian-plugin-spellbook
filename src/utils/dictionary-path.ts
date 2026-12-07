import * as pathModule from "path";
import { promises as fsModule } from "fs";
import * as electronModule from "electron";

interface DictionaryPathResult {
	path: string | null;
	error: string | null;
}

// Node and Electron bindings are typed through narrow local interfaces so the
// module works even when @types/node is absent from a consumer's toolchain.
interface PathLike {
	join(...pathSegments: string[]): string;
}

interface FsPromisesLike {
	access(path: string): Promise<void>;
}

interface ElectronLike {
	app?: {
		getPath?: (name: "userData") => string;
	};
	remote?: {
		app?: {
			getPath?: (name: "userData") => string;
		};
	};
}

interface NodeProcessLike {
	env: Record<string, string | undefined>;
	platform: string;
}

const path = pathModule as unknown as PathLike;
const fs = fsModule as unknown as FsPromisesLike;
const electron = electronModule as unknown as ElectronLike;
// Electron's renderer exposes Node's process on the window object; go through
// window (not globalThis) so popout windows keep resolving the main context.
const nodeProcess = (window as unknown as { process?: NodeProcessLike }).process;

export async function resolveDictionaryPath(userDataPath: string | null): Promise<DictionaryPathResult> {
	const candidates = buildDictionaryPathCandidates(userDataPath);
	for (const candidate of candidates) {
		if (await pathExists(candidate)) {
			return { path: candidate, error: null };
		}
	}

	return {
		path: null,
		error: candidates.length === 0 ? "No candidate dictionary paths available." : "Dictionary file not found.",
	};
}

export function resolveUserDataPath(): string | null {
	try {
		if (electron.app?.getPath) {
			return electron.app.getPath("userData");
		}
		if (electron.remote?.app?.getPath) {
			return electron.remote.app.getPath("userData");
		}
	} catch {
		// Ignore Electron lookup failures.
	}

	return null;
}

function buildDictionaryPathCandidates(userDataPath: string | null): string[] {
	const candidates: string[] = [];
	const env = nodeProcess?.env ?? {};
	const platform = nodeProcess?.platform ?? "";
	const home = env.HOME ?? env.USERPROFILE ?? "";
	const configHome = env.XDG_CONFIG_HOME ?? (home ? path.join(home, ".config") : "");

	if (userDataPath) {
		candidates.push(path.join(userDataPath, "Custom Dictionary.txt"));
	}

	if (platform === "darwin") {
		candidates.push(path.join(home, "Library", "Application Support", "obsidian", "Custom Dictionary.txt"));
		candidates.push(path.join(home, "Library", "Application Support", "Obsidian", "Custom Dictionary.txt"));
	}

	if (platform === "win32") {
		const appData = env.APPDATA ?? "";
		if (appData) {
			candidates.push(path.join(appData, "obsidian", "Custom Dictionary.txt"));
			candidates.push(path.join(appData, "Obsidian", "Custom Dictionary.txt"));
		}
	}

	if (platform === "linux") {
		if (configHome) {
			candidates.push(path.join(configHome, "obsidian", "Custom Dictionary.txt"));
			candidates.push(path.join(configHome, "Obsidian", "Custom Dictionary.txt"));
		}
	}

	return candidates.filter((candidate) => candidate.length > 0);
}

export async function pathExists(candidate: string): Promise<boolean> {
	try {
		await fs.access(candidate);
		return true;
	} catch {
		return false;
	}
}
