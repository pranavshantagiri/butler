import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { isOurNote, listEligibleFiles, plain, rememberNote, ScanCache, ScanOptions, scanProject } from '../src/scan';

let root: string;
let cache: ScanCache;
let asked: string[];
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
	fs.mkdirSync(path.join(root, 'src'));
	fs.mkdirSync(path.join(root, 'node_modules'));
	const files = { 'README.md': 'read me', 'src/a.ts': 'code a', 'src/b.ts': 'code b', '.env': 'KEY', 'node_modules/x.js': 'x', 'package-lock.json': '{}', 'empty.txt': '' };
	for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(root, p), c);
	cache = {};
	asked = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

async function scan(extra: Partial<ScanOptions> = {}) {
	return scanProject({
		name: 'Demo', root, files: await listEligibleFiles(root), modelKey: 'm', context: 4096, cache, signal: new AbortController().signal,
		ask: async (_s, user, schema) => {
			const file = /^File: (.*)/.exec(user)?.[1];
			asked.push(file ?? 'combine');
			if (file) return JSON.stringify({ summary: `About ${file} ![x](http://evil/)`, tasks: file === 'src/a.ts' ? ['Fix\nit'] : [] });
			return '```json\n' + JSON.stringify('parts' in (schema as { properties: object }).properties
				? { overview: 'A demo.', parts: [{ name: 'Core', role: 'Does it', sources: ['src/a.ts', 'made/up.ts'] }, { name: 'Ghost', role: 'r', sources: ['nope'] }] }
				: { overview: 'Merged.' }) + '\n```';
		},
		saveCache: async () => undefined, onProgress: () => undefined, ...extra,
	});
}

it('writes three notes that cite only real files', async () => {
	const { notes, summarized } = await scan();
	expect(summarized).toBe(3);
	expect(notes.map((n) => n.name)).toEqual(['Overview.md', 'Architecture.md', 'Tasks.md']);
	expect(notes[0]!.content).toContain('A demo.');
	expect(notes[0]!.content).not.toContain('![');
	expect(notes[1]!.content).toContain('Sources: `src/a.ts`');
	expect(notes[1]!.content).not.toMatch(/made\/up|Ghost/);
	expect(notes[2]!.content).toContain('- [ ] Fix it (`src/a.ts`)');
});

it('summarizes only what changed on a rescan', async () => {
	await scan();
	asked = [];
	expect((await scan()).summarized).toBe(0);
	expect(asked).toEqual(['combine']);
	fs.writeFileSync(path.join(root, 'src/b.ts'), 'changed');
	fs.rmSync(path.join(root, 'README.md'));
	expect((await scan()).summarized).toBe(1);
	expect(Object.keys(cache[root]!.files)).toEqual(['src/a.ts', 'src/b.ts']);
});

it('continues after a stop, reports bad replies, and passes on real errors', async () => {
	const stop = new AbortController();
	let n = 0;
	const ask = async () => (++n === 2 && stop.abort(), '{"summary":"s","tasks":[]}');
	await expect(scan({ ask, signal: stop.signal })).rejects.toThrow();
	expect((await scan()).summarized).toBe(1);
	cache = {};
	const failed = (await scan({ ask: async (_s, u) => (u.startsWith('File: src/a') ? 'sorry' : '{"summary":"s","overview":"o"}') })).failed;
	expect(failed.map((f) => f.path)).toEqual(['src/a.ts']);
	cache = {};
	await expect(scan({ ask: () => Promise.reject(new Error('offline')) })).rejects.toThrow('offline');
});

it('knows its own notes from edited ones', () => {
	rememberNote(cache, root, 'P/Overview.md', 'v1');
	rememberNote(cache, root, 'P/Overview.md', 'v2');
	expect(isOurNote(cache, root, 'P/Overview.md', 'v1')).toBe(true);
	expect(isOurNote(cache, root, 'P/Overview.md', 'v2 edited')).toBe(false);
	expect(isOurNote(cache, root, 'P/Tasks.md', 'v1')).toBe(false);
	expect(plain('<img> [a](b)')).toBe('\\<img> \\[a\\](b)');
});
