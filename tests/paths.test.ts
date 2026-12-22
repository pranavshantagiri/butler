import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkInsideRoot, cleanVaultPath, isSkippedInProject, listProjectFolder, readProjectText } from '../src/paths';

const vault = (p: unknown) => cleanVaultPath(p, '.obsidian');

describe('cleanVaultPath', () => {
	it('tidies ordinary paths', () => {
		expect(vault('Projects\\Roadmap.md')).toBe('Projects/Roadmap.md');
		expect(vault(' ./a//b/ ')).toBe('a/b');
		expect(vault('/')).toBe('');
		expect(vault('a..b/c.md')).toBe('a..b/c.md');
	});

	it.each([
		'../secret.md', 'a/../../b', 'a/.. /b', '/etc/passwd', 'C:\\Windows', 'c:x', '~/x', '\\\\server\\share',
		'.obsidian/app.json', '.OBSIDIAN/app.json', 'a/.git/config', '.obsidian./x', 'note.md:stream', 'a\u0000b',
		'CON', 'nul.md', 'a/b.', 5, null, undefined,
	])('refuses %j', (bad) => expect(() => vault(bad)).toThrow());

	it('protects a renamed settings folder', () => {
		expect(() => cleanVaultPath('Config/app.json', 'config')).toThrow();
		expect(cleanVaultPath('configs/a.md', 'config')).toBe('configs/a.md');
	});
});

describe('on disk', () => {
	let base: string;
	let root: string;
	beforeAll(() => {
		base = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
		root = path.join(base, 'vault');
		for (const d of ['vault/sub', 'vault/.obsidian', 'vault/node_modules/x', 'vault/src', 'outside']) {
			fs.mkdirSync(path.join(base, d), { recursive: true });
		}
		fs.writeFileSync(path.join(base, 'outside/s.txt'), 'secret');
		fs.writeFileSync(path.join(root, 'src/a.ts'), 'code');
		fs.writeFileSync(path.join(root, '.env.local'), 'KEY=1');
		fs.writeFileSync(path.join(root, 'blob.txt'), Buffer.from([1, 0, 2]));
		fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(201 * 1024));
		// Junctions need no special rights on Windows.
		fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'link'), 'junction');
		fs.symlinkSync(path.join(root, '.obsidian'), path.join(root, 'conf'), 'junction');
		fs.symlinkSync(path.join(root, 'sub'), path.join(root, 'inner'), 'junction');
	});
	afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

	it('follows links and refuses the ones that escape', async () => {
		await expect(checkInsideRoot(root, 'link/s.txt', '.obsidian')).rejects.toThrow('outside');
		await expect(checkInsideRoot(root, 'link/new/deep.md', '.obsidian')).rejects.toThrow('outside');
		await expect(checkInsideRoot(root, 'conf/app.json', '.obsidian')).rejects.toThrow('off limits');
		await expect(checkInsideRoot(root, 'inner/new.md', '.obsidian')).resolves.toContain('sub');
		await expect(checkInsideRoot(root, 'no/such/file.md', '.obsidian')).resolves.toContain('file.md');
	});

	it('reads only safe project files', async () => {
		expect(await readProjectText(root, 'src/a.ts')).toBe('code');
		for (const bad of ['.env.local', 'link/s.txt', 'blob.txt', 'big.txt', 'src', 'missing.ts', '../outside/s.txt', '']) {
			await expect(readProjectText(root, bad), bad).rejects.toThrow();
		}
	});

	it('lists one level without skipped entries', async () => {
		expect((await listProjectFolder(root, '')).map((e) => e.name)).toEqual(['src', 'sub', 'big.txt', 'blob.txt']);
		await expect(listProjectFolder(root, 'node_modules')).rejects.toThrow();
	});
});

it('skips secrets, dependencies and binaries in projects', () => {
	for (const bad of ['.env', 'a/.env.prod', 'k/server.pem', 'id_rsa', '.git/config', 'x/node_modules/y.js', 'dist/a.js', 'a.PNG', '.npmrc', 'credentials.json']) {
		expect(isSkippedInProject(bad, false), bad).toBe(true);
	}
	for (const good of ['src/env.ts', '.github/workflows/ci.yml', 'keyboard.ts', 'README.md', '.gitignore']) {
		expect(isSkippedInProject(good, false), good).toBe(false);
	}
});
