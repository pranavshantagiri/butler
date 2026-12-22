import * as fs from 'fs';
import * as path from 'path';
import { VaultEntry, VaultPort } from '../src/tools';

/** A vault on disk without Obsidian, for tests. */
export class DiskVault implements VaultPort {
	configDir = '.obsidian';
	constructor(readonly root: string) {}
	private full = (p: string) => path.join(this.root, p);
	find(p: string): VaultEntry | null {
		let at = '';
		for (const part of p.split('/')) {
			const names = fs.existsSync(this.full(at)) && fs.statSync(this.full(at)).isDirectory() ? fs.readdirSync(this.full(at)) : [];
			const hit = names.find((n) => n === part) ?? names.find((n) => n.toLowerCase() === part.toLowerCase());
			if (!hit) return null;
			at = at ? `${at}/${hit}` : hit;
		}
		return { path: at, folder: fs.statSync(this.full(at)).isDirectory() };
	}
	list = (p: string) => fs.readdirSync(this.full(p), { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).map((e) => ({ name: e.name, folder: e.isDirectory() }));
	textFiles = () => (fs.readdirSync(this.root, { recursive: true }) as string[]).map((p) => p.replace(/\\/g, '/')).filter((p) => p.endsWith('.md')).map((p) => ({ path: p, size: fs.statSync(this.full(p)).size }));
	exists = async (p: string) => fs.existsSync(this.full(p));
	read = async (p: string) => (fs.existsSync(this.full(p)) && fs.statSync(this.full(p)).isFile() ? fs.readFileSync(this.full(p), 'utf8') : null);
	create = async (p: string, c: string) => {
		fs.mkdirSync(path.dirname(this.full(p)), { recursive: true });
		fs.writeFileSync(this.full(p), c, { flag: 'wx' });
	};
	write = async (p: string, c: string) => fs.writeFileSync(this.full(p), c);
	process = async (p: string, f: (t: string) => string) => fs.writeFileSync(this.full(p), f(fs.readFileSync(this.full(p), 'utf8')));
	createFolder = async (p: string) => fs.mkdirSync(this.full(p));
	move = async (a: string, b: string) => fs.renameSync(this.full(a), this.full(b));
	trash = async (p: string) => fs.rmSync(this.full(p));
	removeEmptyFolder = async (p: string) => {
		if (!fs.existsSync(this.full(p)) || fs.readdirSync(this.full(p)).length) return false;
		fs.rmdirSync(this.full(p));
		return true;
	};
	tree = () => Object.fromEntries((fs.readdirSync(this.root, { recursive: true }) as string[]).map((p) => p.replace(/\\/g, '/')).filter((p) => fs.statSync(this.full(p)).isFile()).sort().map((p) => [p, fs.readFileSync(this.full(p), 'utf8')]));
}
