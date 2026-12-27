import { App, FileSystemAdapter, loadPdfJs, normalizePath, TAbstractFile, TextFileView, TFile, TFolder } from 'obsidian';
import { isPdf, isTextFile } from './paths';
import { VaultEntry, VaultPort } from './tools';

const INDEX_WAIT_MS = 3000;
const MAX_PDF_PAGES = 400;
const MAX_KEPT_PDFS = 4;

interface Pdf {
	numPages: number;
	getPage(page: number): Promise<{ getTextContent(): Promise<{ items: { str?: string; hasEOL?: boolean }[] }> }>;
	destroy(): Promise<void>;
}

/** Gives the tools and undo access to the vault through Obsidian's own API. */
export class ObsidianVault implements VaultPort {
	readonly root: string;
	/** PDFs that were read lately, because reading one takes a while. */
	private readonly pdfs = new Map<string, string>();

	constructor(private readonly app: App) {
		const { adapter } = app.vault;
		if (!(adapter instanceof FileSystemAdapter)) throw new Error('This vault is not a folder on this computer.');
		this.root = adapter.getBasePath();
	}

	get configDir(): string {
		return this.app.vault.configDir;
	}

	private get(path: string): TAbstractFile | null {
		return path ? this.app.vault.getAbstractFileByPath(normalizePath(path)) : this.app.vault.getRoot();
	}

	find(path: string): VaultEntry | null {
		let entry = this.get(path);
		if (!entry) {
			let folder: TAbstractFile | undefined = this.app.vault.getRoot();
			for (const part of path.split('/')) {
				if (!(folder instanceof TFolder)) return null;
				const children: TAbstractFile[] = folder.children;
				folder =
					children.find((child) => child.name === part) ??
					children.find((child) => child.name.toLowerCase() === part.toLowerCase());
			}
			entry = folder ?? null;
		}
		return entry ? { path: entry.path, folder: entry instanceof TFolder } : null;
	}

	list(path: string): { name: string; folder: boolean }[] {
		const folder = this.get(path);
		if (!(folder instanceof TFolder)) return [];
		return folder.children
			.map((child) => ({ name: child.name, folder: child instanceof TFolder }))
			.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
	}

	textFiles(): { path: string; size: number }[] {
		return this.app.vault
			.getFiles()
			.filter((file) => isTextFile(file.path))
			.map((file) => ({ path: file.path, size: file.stat.size }));
	}

	/** Notes and when they last changed. */
	notes(): { path: string; mtime: number }[] {
		return this.app.vault.getMarkdownFiles().map((file) => ({ path: file.path, mtime: file.stat.mtime }));
	}

	/** The text of a note or PDF. */
	text(path: string): Promise<string | null> {
		return isPdf(path) ? this.pdfText(path) : this.read(path);
	}

	async pdfText(path: string): Promise<string> {
		const file = this.get(path);
		if (!(file instanceof TFile)) throw new Error(`There is no PDF "${path}".`);
		const key = `${file.path}\n${file.stat.mtime}`;
		const known = this.pdfs.get(key);
		if (known) return known;
		const pdfjs = (await loadPdfJs()) as { getDocument(source: object): { promise: Promise<Pdf> } };
		const pdf = await pdfjs.getDocument({ data: new Uint8Array(await this.app.vault.readBinary(file)) }).promise;
		const pages: string[] = [];
		let letters = 0;
		try {
			for (let i = 1; i <= Math.min(pdf.numPages, MAX_PDF_PAGES); i++) {
				const { items } = await (await pdf.getPage(i)).getTextContent();
				const text = items.map(({ str = '', hasEOL }) => str + (hasEOL ? '\n' : '')).join('').trim();
				letters += text.length;
				pages.push(`[Page ${i}]\n${text}`);
			}
		} finally {
			await pdf.destroy();
		}
		if (!letters) throw new Error(`${file.name} holds only pictures of pages, so there is no text to read.`);
		const all = pages.join('\n\n');
		this.pdfs.set(key, all);
		for (const old of this.pdfs.keys()) if (this.pdfs.size > MAX_KEPT_PDFS) this.pdfs.delete(old);
		return all;
	}

	async exists(path: string): Promise<boolean> {
		return this.get(path) !== null || this.app.vault.adapter.exists(normalizePath(path));
	}

	async read(path: string): Promise<string | null> {
		const file = await this.indexed(path);
		if (!(file instanceof TFile)) return null;
		await this.saveOpenEditors(file);
		return this.app.vault.read(file);
	}

	/** Another program may have made the file a moment ago, before Obsidian noticed. */
	private async indexed(path: string): Promise<TAbstractFile | null> {
		const deadline = Date.now() + INDEX_WAIT_MS;
		for (;;) {
			const file = this.get(path);
			if (file || Date.now() > deadline || !(await this.app.vault.adapter.exists(normalizePath(path)))) return file;
			await new Promise((resolve) => window.setTimeout(resolve, 100));
		}
	}

	/** Writes out what the user has just typed, so it is not read or overwritten stale. */
	async saveOpenEditors(file?: TFile): Promise<void> {
		const views: TextFileView[] = [];
		this.app.workspace.iterateAllLeaves(({ view }) => {
			if (view instanceof TextFileView && view.file && (!file || view.file === file)) views.push(view);
		});
		for (const view of views) await view.save();
	}

	async create(path: string, content: string): Promise<void> {
		const parts = normalizePath(path).split('/').slice(0, -1);
		for (let i = 1; i <= parts.length; i++) {
			const folder = parts.slice(0, i).join('/');
			if (!(await this.exists(folder))) await this.app.vault.createFolder(folder);
		}
		await this.app.vault.create(normalizePath(path), content);
	}

	async createFolder(path: string): Promise<void> {
		await this.app.vault.createFolder(normalizePath(path));
	}

	async process(path: string, change: (text: string) => string): Promise<void> {
		const file = await this.indexed(path);
		if (!(file instanceof TFile)) throw new Error(`"${path}" is no longer there.`);
		await this.saveOpenEditors(file);
		await this.app.vault.process(file, change);
	}

	write(path: string, content: string): Promise<void> {
		return this.process(path, () => content);
	}

	async move(from: string, to: string): Promise<void> {
		const entry = await this.indexed(from);
		if (!entry) throw new Error(`"${from}" is no longer there.`);
		await this.app.fileManager.renameFile(entry, normalizePath(to));
	}

	async trash(path: string): Promise<void> {
		const file = await this.indexed(path);
		if (!(file instanceof TFile)) throw new Error(`"${path}" is no longer there.`);
		await this.app.fileManager.trashFile(file);
	}

	async removeEmptyFolder(path: string): Promise<boolean> {
		const folder = await this.indexed(path);
		if (!(folder instanceof TFolder)) return false;
		// Ask the disk, because hidden files are not in Obsidian's list.
		const inside = await this.app.vault.adapter.list(folder.path);
		if (inside.files.length || inside.folders.length) return false;
		await this.app.fileManager.trashFile(folder);
		return true;
	}
}
