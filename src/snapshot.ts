import * as fs from 'fs';
import * as path from 'path';
import { decodeText, isTextFile } from './paths';
import { Change } from './undo';

/**
 * Coding agents write to disk themselves. Comparing the vault before and after
 * a request shows what they changed, so it can be undone. No Obsidian imports.
 */

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const PARALLEL = 32;

interface FileState {
	mtime: number;
	size: number;
	/** Null when the file is binary or too large to keep. */
	text: string | null;
}

export interface Snapshot {
	files: Map<string, FileState>;
	folders: Set<string>;
}

export interface SnapshotDiff {
	changes: Change[];
	/** Changed files whose old content was not kept. */
	notUndoable: string[];
}

/** Reuses text from an earlier snapshot for files that did not change. */
export async function takeSnapshot(root: string, configDir: string, previous?: Snapshot): Promise<Snapshot> {
	const snapshot: Snapshot = { files: new Map(), folders: new Set() };
	const found: string[] = [];
	const walk = async (folder: string): Promise<void> => {
		const entries = await fs.promises.readdir(path.join(root, folder), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const relative = folder ? `${folder}/${entry.name}` : entry.name;
			if (entry.name.startsWith('.') || relative === configDir) continue;
			if (entry.isDirectory()) {
				snapshot.folders.add(relative);
				await walk(relative);
			} else if (entry.isFile()) found.push(relative);
		}
	};
	await walk('');

	let total = 0;
	const load = async (relative: string): Promise<void> => {
		try {
			const full = path.join(root, relative);
			const { mtimeMs: mtime, size } = await fs.promises.stat(full);
			const known = previous?.files.get(relative);
			let text: string | null = null;
			if (known && known.mtime === mtime && known.size === size) text = known.text;
			else if (isTextFile(relative) && size <= MAX_FILE_BYTES && total + size <= MAX_TOTAL_BYTES) {
				text = decodeText(await fs.promises.readFile(full));
			}
			if (text !== null) total += size;
			snapshot.files.set(relative, { mtime, size, text });
		} catch {
			// The file went away while looking.
		}
	};
	const queue = found.sort();
	await Promise.all(
		Array.from({ length: PARALLEL }, async () => {
			for (let next = queue.pop(); next !== undefined; next = queue.pop()) await load(next);
		}),
	);
	return snapshot;
}

export function compareSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
	const changes: Change[] = [];
	const notUndoable: string[] = [];
	for (const folder of [...after.folders].sort()) {
		if (!before.folders.has(folder)) changes.push({ kind: 'folder', path: folder });
	}
	for (const [file, now] of [...after.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
		const old = before.files.get(file);
		if (old && old.mtime === now.mtime && old.size === now.size) continue;
		if (now.text === null || (old && old.text === null)) notUndoable.push(file);
		else if (!old) changes.push({ kind: 'create', path: file, content: now.text });
		else if (old.text !== now.text) changes.push({ kind: 'edit', path: file, before: old.text!, after: now.text });
	}
	for (const [file, old] of before.files) {
		if (after.files.has(file)) continue;
		if (old.text === null) notUndoable.push(file);
		else changes.push({ kind: 'delete', path: file, before: old.text });
	}
	return { changes, notUndoable };
}
