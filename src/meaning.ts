import { fixTables } from './tables';

/** Finds notes by what they are about, with an index made on this computer. No Obsidian imports. */

const PART_CHARS = 900;
const MIN_CHARS = 25;
/** Enough for a long note. The rest of a huge file adds time and little else. */
const MAX_PARTS = 80;
const BATCH = 16;
const SAVE_EVERY = 40;
/** Every note is a little like every other. Those this far behind the best one only fill the list. */
const MAX_BEHIND = 0.08;

export interface Embedder {
	model: string;
	embed(texts: string[], signal: AbortSignal): Promise<number[][]>;
}

export interface Hit {
	path: string;
	/** Where the part that fits starts. */
	at: number;
	score: number;
}

interface IndexedFile {
	mtime: number;
	at: number[];
	vectors: Int8Array;
}

interface SavedIndex {
	model: string;
	files: Record<string, { mtime: number; at: number[]; vectors: string }>;
}

/** Cuts a note at headings and empty lines into parts that are each about one thing. */
export function splitNote(text: string): { at: number; text: string }[] {
	const start = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)?.[0].length ?? 0;
	const parts: { at: number; text: string }[] = [];
	let at = start;
	let end = start;
	const flush = () => {
		// Drawn lines say nothing about the topic.
		const part = fixTables(text.slice(at, end)).text.trim();
		if (part.length >= MIN_CHARS) parts.push({ at, text: part.slice(0, PART_CHARS * 2) });
		at = end;
	};
	for (const block of text.slice(start).split(/(?<=\n[ \t]*\r?\n)|(?=^#{1,6} )/m)) {
		if (end > at && (end - at + block.length > PART_CHARS || /^#{1,6} /.test(block))) {
			// A heading alone, or a line or two, goes with what follows.
			if (end - at > PART_CHARS / 4 || end - at + block.length > PART_CHARS) flush();
		}
		let rest = block;
		while (rest.length > PART_CHARS) {
			const cut = Math.max(rest.lastIndexOf('\n', PART_CHARS), rest.lastIndexOf(' ', PART_CHARS));
			const length = cut > PART_CHARS / 2 ? cut + 1 : PART_CHARS;
			end += length;
			flush();
			rest = rest.slice(length);
		}
		end += rest.length;
	}
	flush();
	return parts.slice(0, MAX_PARTS);
}

/** Search models are trained to be told what a text is for. */
export function forSearch(model: string, text: string, kind: 'note' | 'question'): string {
	if (/nomic-embed/i.test(model)) return `${kind === 'note' ? 'search_document' : 'search_query'}: ${text}`;
	if (/embeddinggemma/i.test(model)) return kind === 'note' ? `title: none | text: ${text}` : `task: search result | query: ${text}`;
	if (/mxbai-embed|snowflake-arctic-embed/i.test(model) && kind === 'question') return `Represent this sentence for searching relevant passages: ${text}`;
	return text;
}

/** One byte for each number is a quarter of the size and ranks the same. */
function small(vector: number[]): Int8Array {
	const length = Math.hypot(...vector) || 1;
	return Int8Array.from(vector, (value) => Math.round((value / length) * 127));
}

function likeness(a: Int8Array, b: Int8Array, offset: number): number {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += a[i]! * b[offset + i]!;
	return sum / (127 * 127);
}

export class MeaningIndex {
	private model = '';
	private files = new Map<string, IndexedFile>();
	private loaded = false;

	constructor(private readonly store: { read(): Promise<string | null>; write(text: string): Promise<void> }) {}

	get size(): number {
		return this.files.size;
	}

	async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const saved = JSON.parse((await this.store.read()) ?? '{}') as SavedIndex;
			this.model = saved.model ?? '';
			for (const [path, { mtime, at, vectors }] of Object.entries(saved.files ?? {})) {
				this.files.set(path, { mtime, at, vectors: new Int8Array(Buffer.from(vectors, 'base64')) });
			}
		} catch {
			// A damaged index is made again.
			this.files.clear();
		}
	}

	private save(): Promise<void> {
		const files: SavedIndex['files'] = {};
		for (const [path, { mtime, at, vectors }] of this.files) files[path] = { mtime, at, vectors: Buffer.from(vectors.buffer, vectors.byteOffset, vectors.length).toString('base64') };
		return this.store.write(JSON.stringify({ model: this.model, files }));
	}

	async clear(): Promise<void> {
		this.files.clear();
		this.loaded = true;
		await this.save();
	}

	/** Reads new and changed notes and forgets deleted ones. What is done so far is kept when it is stopped. */
	async update(
		notes: { path: string; mtime: number }[],
		read: (path: string) => Promise<string | null>,
		embedder: Embedder,
		signal: AbortSignal,
		onProgress?: (done: number, total: number) => void,
	): Promise<void> {
		await this.load();
		if (this.model !== embedder.model) this.files.clear();
		this.model = embedder.model;
		const present = new Set(notes.map(({ path }) => path));
		let changed = false;
		for (const path of this.files.keys()) if (!present.has(path)) changed = this.files.delete(path);
		const todo = notes.filter(({ path, mtime }) => this.files.get(path)?.mtime !== mtime);
		let sinceSave = 0;
		try {
			for (const [i, { path, mtime }] of todo.entries()) {
				if (signal.aborted) return;
				onProgress?.(i, todo.length);
				const parts = splitNote((await read(path)) ?? '');
				const vectors: Int8Array[] = [];
				for (let from = 0; from < parts.length; from += BATCH) {
					// The name often says what a note is about when its text does not.
					const name = path.split('/').pop()!.replace(/\.[^.]+$/, '');
					const texts = parts.slice(from, from + BATCH).map((part) => forSearch(embedder.model, `${name}\n${part.text}`, 'note'));
					vectors.push(...(await embedder.embed(texts, signal)).map(small));
				}
				const width = vectors[0]?.length ?? 0;
				const all = new Int8Array(width * vectors.length);
				vectors.forEach((vector, k) => all.set(vector, k * width));
				this.files.set(path, { mtime, at: parts.map((part) => part.at), vectors: all });
				changed = true;
				if (++sinceSave >= SAVE_EVERY) {
					sinceSave = 0;
					await this.save();
				}
			}
			onProgress?.(todo.length, todo.length);
		} finally {
			if (changed) await this.save();
		}
	}

	private rank(queries: Int8Array[], limit: number, except?: string): Hit[] {
		const hits: Hit[] = [];
		for (const [path, { at, vectors }] of this.files) {
			if (path === except || !at.length) continue;
			const width = vectors.length / at.length;
			let best: Hit | null = null;
			for (let k = 0; k < at.length; k++) {
				for (const query of queries) {
					if (query.length !== width) continue;
					const score = likeness(query, vectors, k * width);
					if (!best || score > best.score) best = { path, at: at[k]!, score };
				}
			}
			if (best) hits.push(best);
		}
		hits.sort((a, b) => b.score - a.score);
		return hits.filter(({ score }) => score >= hits[0]!.score - MAX_BEHIND).slice(0, limit);
	}

	async search(question: string, embedder: Embedder, signal: AbortSignal, limit = 6): Promise<Hit[]> {
		const [vector] = await embedder.embed([forSearch(embedder.model, question, 'question')], signal);
		return vector ? this.rank([small(vector)], limit) : [];
	}

	/** Other notes about the same things as one that is already in the index. */
	related(path: string, limit = 6): Hit[] {
		const file = this.files.get(path);
		if (!file?.at.length) return [];
		const width = file.vectors.length / file.at.length;
		// The average says what the whole note is about.
		const sum = new Array<number>(width).fill(0);
		file.vectors.forEach((value, i) => (sum[i % width]! += value));
		return this.rank([small(sum)], limit, path);
	}
}

/** The topic of a message that only asks to find notes, which needs no chat model. */
export function wantedTopic(message: string): string | null {
	const topic = /^(?:please )?(?:find|show|search|list|get)(?: me)?(?: all)?(?: of)?(?: my| the)? notes? (?:about|on|for|like|related to|that (?:mention|talk about)) (.+?)[.?!\s]*$/i.exec(message.trim())?.[1];
	// Anything more than finding is for the chat model.
	return topic && !/\b(?:and|then) (?:delete|move|edit|change|summari[sz]e|make|create|put|tag|tell|list|add|explain)\b/i.test(topic) ? topic : null;
}

/** The best installed model for this, if there is one. */
export function searchModel(names: string[]): string | null {
	const wanted = [/embeddinggemma/i, /nomic-embed/i, /mxbai-embed/i, /bge-/i, /embed|minilm/i];
	for (const pattern of wanted) {
		const found = names.find((name) => pattern.test(name));
		if (found) return found;
	}
	return null;
}
