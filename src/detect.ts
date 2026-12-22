import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AGENT_PRESETS } from './providers';

/** Finds installed coding agents by looking for their programs. Starts nothing. No Obsidian imports. */

export type AgentState = 'ready' | 'needs-connector' | 'missing';

/** The bin folders of each installed version, newest first. */
function versionFolders(parent: string, ...rest: string[]): string[] {
	try {
		return fs
			.readdirSync(parent)
			.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
			.map((version) => path.join(parent, version, ...rest));
	} catch {
		return [];
	}
}

/** Where installers and Node version managers put programs. */
export function commonFolders(home = os.homedir(), windows = process.platform === 'win32', env = process.env): string[] {
	const inHome = (...parts: string[]) => path.join(home, ...parts);
	const shared = [inHome('.local', 'bin'), inHome('.bun', 'bin'), inHome('.opencode', 'bin'), inHome('.cargo', 'bin')];
	if (windows) {
		const roaming = env.APPDATA || inHome('AppData', 'Roaming');
		const local = env.LOCALAPPDATA || inHome('AppData', 'Local');
		return [
			path.join(roaming, 'npm'),
			path.join(local, 'pnpm'),
			path.join(local, 'Volta', 'bin'),
			path.join(local, 'Microsoft', 'WinGet', 'Links'),
			inHome('scoop', 'shims'),
			...shared,
		];
	}
	return [
		'/opt/homebrew/bin',
		'/usr/local/bin',
		'/home/linuxbrew/.linuxbrew/bin',
		'/snap/bin',
		...shared,
		inHome('.npm-global', 'bin'),
		inHome('.volta', 'bin'),
		inHome('.asdf', 'shims'),
		inHome('.local', 'share', 'mise', 'shims'),
		inHome('.local', 'share', 'pnpm'),
		inHome('Library', 'pnpm'),
		inHome('.nix-profile', 'bin'),
		...versionFolders(inHome('.nvm', 'versions', 'node'), 'bin'),
		...versionFolders(inHome('.local', 'share', 'fnm', 'node-versions'), 'installation', 'bin'),
		...versionFolders(inHome('Library', 'Application Support', 'fnm', 'node-versions'), 'installation', 'bin'),
	];
}

/**
 * The search path plus the common folders. Apps started from the macOS Dock or a
 * Linux menu do not see the shell's search path, and on Windows an app that was
 * open during an installation still has the old one.
 */
export function fullPath(): string {
	const current = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter);
	return [...new Set([...current, ...commonFolders()])].filter(Boolean).join(path.delimiter);
}

/** The names of all programs in the given folders, without the Windows extension. */
export async function listPrograms(searchPath = fullPath(), windows = process.platform === 'win32'): Promise<Set<string>> {
	const folders = [...new Set(searchPath.split(path.delimiter))].filter((folder) => path.isAbsolute(folder));
	const lists = await Promise.all(folders.map((folder) => fs.promises.readdir(folder).catch((): string[] => [])));
	const names = lists.flat();
	if (!windows) return new Set(names);
	const extensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';');
	return new Set(
		names
			.map((name) => name.toLowerCase())
			.filter((name) => extensions.includes(path.extname(name)))
			.map((name) => name.slice(0, -path.extname(name).length)),
	);
}

export function agentStates(programs: Set<string>): Record<string, AgentState> {
	return Object.fromEntries(
		AGENT_PRESETS.map(({ id, command, program }): [string, AgentState] => {
			if (programs.has(command.split(' ')[0] ?? '')) return [id, 'ready'];
			return [id, program && programs.has(program) ? 'needs-connector' : 'missing'];
		}),
	);
}
