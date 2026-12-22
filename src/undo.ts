/** The change log and its reversal. No Obsidian imports. */

export type Change =
	| { kind: 'folder'; path: string }
	| { kind: 'create'; path: string; content: string }
	| { kind: 'edit'; path: string; before: string; after: string }
	| { kind: 'move'; from: string; to: string }
	| { kind: 'delete'; path: string; before: string };

interface LoggedRequest {
	id: number;
	time: number;
	label: string;
	/** Made by a coding agent and found by comparing files. */
	external?: boolean;
	changes: Change[];
}

export interface LogStorage {
	read(): Promise<string | null>;
	write(text: string): Promise<void>;
}

/** What undoing needs from the vault. Paths are relative to the vault. */
export interface UndoFiles {
	/** The text of a file, or null if there is no file at the path. */
	read(path: string): Promise<string | null>;
	exists(path: string): Promise<boolean>;
	/** Creates missing parent folders too. */
	create(path: string, content: string): Promise<void>;
	write(path: string, content: string): Promise<void>;
	move(from: string, to: string): Promise<void>;
	trash(path: string): Promise<void>;
	/** Returns false if the folder is not empty or is gone. */
	removeEmptyFolder(path: string): Promise<boolean>;
}

export interface UndoPreview {
	label: string;
	count: number;
	paths: string[];
	/** Files that changed after they were written here. */
	conflicts: string[];
	external: boolean;
}

export interface UndoResult {
	undone: number;
	/** What could not be put back exactly, in plain words. */
	notes: string[];
}

const MAX_REQUESTS = 50;

export class ChangeLog {
	private requests: LoggedRequest[] = [];
	private current: LoggedRequest | null = null;
	private saving: Promise<void> = Promise.resolve();

	constructor(private readonly storage: LogStorage) {}

	async load(): Promise<void> {
		const text = await this.storage.read();
		if (!text) return;
		try {
			const data = JSON.parse(text) as { requests?: LoggedRequest[] };
			if (Array.isArray(data.requests)) this.requests = data.requests;
		} catch {
			// A damaged log must not stop the plugin from loading.
			this.requests = [];
		}
	}

	/** Changes recorded after this belong to one request and are undone together. */
	beginRequest(label: string, external = false): void {
		const id = (this.requests[this.requests.length - 1]?.id ?? 0) + 1;
		this.current = { id, time: Date.now(), label: label.slice(0, 80), changes: [], ...(external ? { external } : {}) };
	}

	/**
	 * Saves the change first and then makes it, so a crash in between cannot
	 * leave a change that undo does not know about.
	 */
	async record<T>(change: Change, apply: () => Promise<T>): Promise<T> {
		const request = this.add(change);
		try {
			await this.save();
			return await apply();
		} catch (error) {
			request.changes.splice(request.changes.indexOf(change), 1);
			this.dropEmpty();
			await this.save().catch(() => undefined);
			throw error;
		}
	}

	/** Records changes that another program has already made. */
	async recordDone(changes: Change[]): Promise<void> {
		if (!changes.length) return;
		for (const change of changes) this.add(change);
		await this.save();
	}

	private add(change: Change): LoggedRequest {
		if (!this.current) this.beginRequest('');
		const request = this.current!;
		if (!this.requests.includes(request)) this.requests.push(request);
		request.changes.push(change);
		if (this.requests.length > MAX_REQUESTS) this.requests.splice(0, this.requests.length - MAX_REQUESTS);
		return request;
	}

	private dropEmpty(): void {
		this.requests = this.requests.filter((request) => request.changes.length > 0);
	}

	private save(): Promise<void> {
		const next = this.saving
			.catch(() => undefined)
			.then(() => this.storage.write(JSON.stringify({ version: 1, requests: this.requests })));
		this.saving = next;
		return next;
	}

	get canUndo(): boolean {
		return this.requests.length > 0;
	}

	/** Describes the next undo, including files that were edited since. */
	async preview(files: UndoFiles): Promise<UndoPreview | null> {
		const request = this.requests[this.requests.length - 1];
		if (!request) return null;
		const conflicts = new Set<string>();
		// What each file will hold once the newer changes have been undone.
		const expected = new Map<string, string | null>();
		const read = async (path: string) => (expected.has(path) ? expected.get(path)! : files.read(path));
		for (const change of [...request.changes].reverse()) {
			switch (change.kind) {
				case 'create':
					if ((await read(change.path)) !== change.content) conflicts.add(change.path);
					expected.set(change.path, null);
					break;
				case 'edit':
					if ((await read(change.path)) !== change.after) conflicts.add(change.path);
					expected.set(change.path, change.before);
					break;
				case 'delete':
					if ((await read(change.path)) !== null) conflicts.add(change.path);
					expected.set(change.path, change.before);
					break;
				case 'move': {
					const content = await read(change.to);
					const present = content !== null || (await files.exists(change.to));
					if (!present || (!expected.has(change.from) && (await files.exists(change.from)))) conflicts.add(change.to);
					expected.set(change.to, null);
					if (content !== null) expected.set(change.from, content);
					break;
				}
			}
		}
		const paths = [...new Set(request.changes.map((c) => (c.kind === 'move' ? c.to : c.path)))];
		return { label: request.label, count: request.changes.length, paths, conflicts: [...conflicts], external: request.external ?? false };
	}

	/** Reverses the last request, newest change first. */
	async undoLast(files: UndoFiles): Promise<UndoResult> {
		const request = this.requests[this.requests.length - 1];
		const result: UndoResult = { undone: 0, notes: [] };
		if (!request) return result;
		if (this.current === request) this.current = null;
		// A file that could not be moved back keeps its new path, so older
		// changes to it must not touch whatever sits at the old path now.
		const stuck: { from: string; to: string }[] = [];
		while (request.changes.length) {
			const change = followStuck(request.changes[request.changes.length - 1]!, stuck);
			const note = await undoChange(change, files);
			if (note && change.kind === 'move') stuck.unshift({ from: change.from, to: change.to });
			if (note) result.notes.push(note);
			else result.undone++;
			// Saved step by step, so an error halfway leaves only what is still to do.
			request.changes.pop();
			this.dropEmpty();
			await this.save();
		}
		return result;
	}
}

function followStuck(change: Change, stuck: { from: string; to: string }[]): Change {
	const follow = (path: string) => {
		for (const { from, to } of stuck) {
			if (path === from || path.startsWith(`${from}/`)) return to + path.slice(from.length);
		}
		return path;
	};
	return change.kind === 'move' ? { ...change, to: follow(change.to) } : { ...change, path: follow(change.path) };
}

/** Returns a note if the change could not be reversed as it was. */
async function undoChange(change: Change, files: UndoFiles): Promise<string | null> {
	switch (change.kind) {
		case 'folder':
			if (await files.removeEmptyFolder(change.path)) return null;
			return (await files.exists(change.path)) ? `Kept the folder ${change.path} because it is not empty.` : null;
		case 'create':
			if ((await files.read(change.path)) === null) return `${change.path} was already gone.`;
			await files.trash(change.path);
			return null;
		case 'edit':
			if ((await files.read(change.path)) === null) await files.create(change.path, change.before);
			else await files.write(change.path, change.before);
			return null;
		case 'move':
			if (!(await files.exists(change.to))) return `${change.to} is gone, so it was not moved back.`;
			if (await files.exists(change.from)) return `${change.from} exists again, so ${change.to} stayed where it is.`;
			await files.move(change.to, change.from);
			return null;
		case 'delete': {
			if (!(await files.exists(change.path))) {
				await files.create(change.path, change.before);
				return null;
			}
			const spare = await freeName(change.path, files);
			await files.create(spare, change.before);
			return `${change.path} exists again, so the deleted text was restored as ${spare}.`;
		}
	}
}

async function freeName(path: string, files: UndoFiles): Promise<string> {
	const dot = path.lastIndexOf('.');
	const [stem, extension] = dot > path.lastIndexOf('/') ? [path.slice(0, dot), path.slice(dot)] : [path, ''];
	for (let i = 1; ; i++) {
		const candidate = `${stem} (restored${i > 1 ? ` ${i}` : ''})${extension}`;
		if (!(await files.exists(candidate))) return candidate;
	}
}
