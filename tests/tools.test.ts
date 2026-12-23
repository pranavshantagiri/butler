import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addToEnd, Proposal, Tools } from '../src/tools';
import { ChangeLog } from '../src/undo';
import { DiskVault } from './disk-vault';

let root: string;
let vault: DiskVault;
let log: ChangeLog;
let cards: Proposal[];
let answer: (p: Proposal) => boolean | Promise<boolean>;
let auto = false;
let tools: Tools;
const start = { 'Notes/Day.md': 'one\ntwo\nthree\n', 'win.md': 'a\r\nb\r\nc\r\n' };

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
	fs.mkdirSync(path.join(root, 'Notes'));
	for (const [p, c] of Object.entries(start)) fs.writeFileSync(path.join(root, p), c);
	vault = new DiskVault(root);
	log = new ChangeLog({ read: async () => null, write: async () => undefined });
	log.beginRequest('test');
	cards = [];
	answer = () => true;
	auto = false;
	tools = new Tools({
		vault, log, projects: () => [{ name: 'Proj', folder: root }], autoApplyNew: () => auto,
		approve: async (p) => (cards.push(p), answer(p)), onActivity: () => undefined,
	});
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const run = (name: string, args: Record<string, unknown> | null) => tools.execute({ name, args });

describe('reading', () => {
	it('lists, searches and reads, forgiving case and a missing extension', async () => {
		expect((await run('list_files', {})).text).toBe('Notes/\nwin.md');
		expect((await run('list_files', { folder: 'notes' })).text).toBe('Day.md');
		expect((await run('search', { query: 'TWO' })).text).toBe('Notes/Day.md:2: two');
		expect((await run('search', { query: 'zebra' })).text).toContain('Nothing found');
		expect((await run('read_note', { path: 'notes/day' })).text).toContain('one\ntwo');
	});

	it('pages long notes without losing anything', async () => {
		const long = Array.from({ length: 3000 }, (_, i) => `${i}😀`).join(' ');
		fs.writeFileSync(path.join(root, 'long.md'), long);
		let offset: number | string = 0;
		let all = '';
		for (;;) {
			const { text } = await run('read_note', { path: 'long.md', offset: String(offset) });
			const lines = text.split('\n');
			all += lines.slice(1, -1).join('\n');
			const next = /use offset (\d+)/.exec(lines[lines.length - 1]!);
			if (!next) break;
			offset = next[1]!;
		}
		expect(all).toBe(long);
	});

	it('explains bad calls', async () => {
		expect((await run('nope', {})).text).toContain('list_files');
		expect((await run('read_note', null)).text).toContain('JSON');
		expect((await run('read_note', {})).text).toContain('"path" is missing');
		expect((await run('read_note', { path: 'win.md', offset: 'x' })).text).toContain('whole number');
		expect((await run('read_project_file', { project: 'other', path: 'a' })).text).toContain('Proj');
	});
});

describe('changing', () => {
	it('undoes create, edit, move and delete', async () => {
		const steps: [string, Record<string, unknown>][] = [
			['create_folder', { path: 'New/Deep' }],
			['create_note', { path: 'Projects/2026/Plan', content: '# Plan' }],
			['edit_note', { path: 'Notes/Day.md', old_text: 'two', new_text: '$& $1 2' }],
			['move', { from: 'Notes/Day.md', to: 'Archive/Day 1' }],
			['delete', { path: 'win.md' }],
		];
		for (const [name, args] of steps) expect(await run(name, args)).toMatchObject({ ok: true });
		expect(vault.tree()).toEqual({ 'Archive/Day 1.md': 'one\n$& $1 2\nthree\n', 'Projects/2026/Plan.md': '# Plan' });
		expect((await log.preview(vault))!.conflicts).toEqual([]);
		expect((await log.undoLast(vault)).notes).toEqual([]);
		expect(vault.tree()).toEqual(start);
		expect(fs.readdirSync(root).sort()).toEqual(['Notes', 'win.md']);
	});

	it('refuses paths outside the vault without showing a card', async () => {
		for (const bad of ['../x.md', '/x.md', 'C:/x.md', '.obsidian/x.md']) {
			for (const [name, args] of [
				['create_note', { path: bad, content: '' }], ['move', { from: 'win.md', to: bad }], ['delete', { path: bad }],
				['read_note', { path: bad }], ['edit_note', { path: bad, old_text: 'a', new_text: 'b' }], ['create_folder', { path: bad }],
			] as const) expect((await run(name, args)).ok, `${name} ${bad}`).toBe(false);
		}
		expect(cards).toHaveLength(0);
		expect(vault.tree()).toEqual(start);
	});

	it('never overwrites', async () => {
		expect((await run('create_note', { path: 'WIN.md', content: 'x' })).text).toContain('already exists');
		expect((await run('move', { from: 'Notes/Day.md', to: 'Win.md' })).text).toContain('already exists');
		expect((await run('move', { from: 'Notes', to: 'notes/inner' })).text).toContain('into itself');
		expect((await run('delete', { path: 'Notes' })).text).toContain('Folders cannot be deleted');
		expect(vault.tree()).toEqual(start);
	});

	it('keeps Windows line breaks and needs one exact match', async () => {
		expect((await run('edit_note', { path: 'win.md', old_text: 'a\nb', new_text: 'x\ny' })).ok).toBe(true);
		expect(vault.tree()['win.md']).toBe('x\r\ny\r\nc\r\n');
		expect((await run('edit_note', { path: 'Notes/Day.md', old_text: 'e', new_text: 'x' })).text).toContain('more than once');
		expect((await run('edit_note', { path: 'Notes/Day.md', old_text: 'zzz', new_text: 'x' })).text).toContain('not found');
		expect((await run('edit_note', { path: 'Notes/Day.md', old_text: '', new_text: 'x' })).text).toContain('empty');
	});

	it('adds to the end of a note in the style of its list', async () => {
		expect((await run('add_to_note', { path: 'win.md', text: 'd' })).ok).toBe(true);
		expect(vault.tree()['win.md']).toBe('a\r\nb\r\nc\r\nd\r\n');
		await log.undoLast(vault);
		expect(vault.tree()).toEqual(start);
		expect((await run('add_to_note', { path: 'win.md', text: ' ' })).text).toContain('empty');
		expect(addToEnd('- [x] a #x\n\t- [ ] sub', 'buy milk')).toBe('- [x] a #x\n\t- [ ] sub\n- [ ] buy milk');
		expect(addToEnd('- a\n', '- b\n- c\n')).toBe('- a\n- b\n- c\n');
		expect(addToEnd('- a\n', '## More\ntext')).toBe('- a\n\n## More\ntext\n');
		expect(addToEnd('', 'x')).toBe('x\n');
	});

	it('suggests notes with a similar name', async () => {
		expect((await run('add_to_note', { path: 'My day list', text: 'x' })).text).toContain('Did you mean: Notes/Day.md');
		expect((await run('read_note', { path: 'zebra' })).text).toContain('Use search');
	});

	it('rewrites a whole note and says what goes missing', async () => {
		expect((await run('rewrite_note', { path: 'win.md', content: 'c\nb' })).ok).toBe(true);
		expect(vault.tree()['win.md']).toBe('c\r\nb');
		expect(cards[0]!.note).toContain('1 line of');
		expect((await run('rewrite_note', { path: 'win.md', content: ' ' })).text).toContain('empty');
		expect(cards).toHaveLength(1);
		await log.undoLast(vault);
		expect(vault.tree()).toEqual(start);
	});

	it('groups by tag only when approved, and undoes it', async () => {
		const note = '- a #x\n- b #y\n- c #x #y\n';
		fs.writeFileSync(path.join(root, 'tags.md'), note);
		answer = () => false;
		expect(tools.settled).toBe(false);
		expect((await run('group_by_tag', { path: 'tags' })).text).toContain('Rejected');
		expect(tools.settled).toBe(true);
		expect(vault.tree()['tags.md']).toBe(note);
		answer = () => true;
		expect((await run('group_by_tag', { path: 'tags' })).ok).toBe(true);
		expect(vault.tree()['tags.md']).toBe('## x\n\n- a #x\n- c #x #y\n\n## y\n\n- b #y\n');
		expect((await run('group_by_tag', { path: 'tags' })).text).toContain('already grouped');
		expect((await run('group_by_tag', { path: 'win.md' })).text).toContain('no tags');
		await log.undoLast(vault);
		expect(vault.tree()['tags.md']).toBe(note);
	});

	it('refuses when the file changed while the card was open', async () => {
		answer = () => (fs.writeFileSync(path.join(root, 'win.md'), 'mine'), true);
		for (const [name, args] of [
			['edit_note', { path: 'win.md', old_text: 'b', new_text: 'x' }],
			['delete', { path: 'win.md' }],
			['move', { from: 'win.md', to: 'other.md' }],
		] as const) {
			fs.writeFileSync(path.join(root, 'win.md'), 'a\r\nb');
			expect((await run(name, args)).text, name).toContain('changed after');
			expect(vault.tree()['win.md']).toBe('mine');
		}
		answer = () => (fs.writeFileSync(path.join(root, 'fresh.md'), 'mine'), true);
		expect((await run('create_note', { path: 'fresh.md', content: 'x' })).ok).toBe(false);
		expect(vault.tree()['fresh.md']).toBe('mine');
		expect(log.canUndo).toBe(false);
	});

	it('refuses when a folder becomes a link that leads outside', async () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
		answer = () => {
			fs.renameSync(path.join(root, 'Notes'), path.join(root, 'Was'));
			fs.symlinkSync(outside, path.join(root, 'Notes'), 'junction');
			return true;
		};
		expect((await run('create_note', { path: 'Notes/x.md', content: 'x' })).text).toContain('outside');
		expect(fs.readdirSync(outside)).toEqual([]);
		fs.rmSync(outside, { recursive: true });
	});

	it('passes on a rejection, and auto-applies only new notes and folders', async () => {
		answer = () => false;
		expect((await run('create_note', { path: 'n.md', content: 'x' })).text).toContain('Rejected by user');
		auto = true;
		cards = [];
		expect((await run('create_note', { path: 'n.md', content: 'x' })).ok).toBe(true);
		expect((await run('create_folder', { path: 'F' })).ok).toBe(true);
		expect(cards).toHaveLength(0);
		expect((await run('delete', { path: 'n.md' })).ok).toBe(false);
		expect((await run('edit_note', { path: 'n.md', old_text: 'x', new_text: 'y' })).ok).toBe(false);
		expect(cards).toHaveLength(2);
	});
});
