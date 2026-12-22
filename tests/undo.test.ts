import { beforeEach, describe, expect, it } from 'vitest';
import { diffLines } from '../src/diff';
import { ChangeLog, UndoFiles } from '../src/undo';

class Memory implements UndoFiles {
	files = new Map<string, string>();
	folders = new Set<string>();
	read = async (p: string) => this.files.get(p) ?? null;
	exists = async (p: string) => this.files.has(p) || this.folders.has(p);
	create = async (p: string, c: string) => void this.files.set(p, c);
	write = this.create;
	trash = async (p: string) => void this.files.delete(p);
	move = async (a: string, b: string) => {
		this.files.set(b, this.files.get(a)!);
		this.files.delete(a);
	};
	removeEmptyFolder = async (p: string) => {
		if ([...this.files.keys(), ...this.folders].some((f) => f.startsWith(`${p}/`))) return false;
		return this.folders.delete(p);
	};
}

let saved: string | null;
let files: Memory;
let log: ChangeLog;
const storage = { read: async () => saved, write: async (t: string) => void (saved = t) };

beforeEach(() => {
	saved = null;
	files = new Memory();
	log = new ChangeLog(storage);
});

async function busyRequest() {
	files.files.set('old.md', 'old');
	files.files.set('note.md', 'one');
	log.beginRequest('busy');
	await log.record({ kind: 'folder', path: 'P' }, async () => files.folders.add('P'));
	await log.record({ kind: 'create', path: 'P/n.md', content: 'new' }, () => files.create('P/n.md', 'new'));
	await log.record({ kind: 'edit', path: 'note.md', before: 'one', after: 'two' }, () => files.write('note.md', 'two'));
	await log.record({ kind: 'edit', path: 'note.md', before: 'two', after: 'three' }, () => files.write('note.md', 'three'));
	await log.record({ kind: 'move', from: 'note.md', to: 'P/moved.md' }, () => files.move('note.md', 'P/moved.md'));
	await log.record({ kind: 'delete', path: 'old.md', before: 'old' }, () => files.trash('old.md'));
}

describe('ChangeLog', () => {
	it('reverses a mixed request after a restart', async () => {
		await busyRequest();
		log = new ChangeLog(storage);
		await log.load();
		expect((await log.preview(files))!.conflicts).toEqual([]);
		expect(await log.undoLast(files)).toEqual({ undone: 6, notes: [] });
		expect(Object.fromEntries(files.files)).toEqual({ 'old.md': 'old', 'note.md': 'one' });
		expect(files.folders.size).toBe(0);
		expect(log.canUndo).toBe(false);
	});

	it('spots later edits and keeps a folder that is in use', async () => {
		await busyRequest();
		files.files.set('P/n.md', 'mine now');
		files.files.set('P/other.md', 'x');
		expect((await log.preview(files))!.conflicts).toEqual(['P/n.md']);
		const result = await log.undoLast(files);
		expect(result.notes).toEqual([expect.stringContaining('not empty')]);
		expect(files.files.has('P/other.md')).toBe(true);
	});

	it('never overwrites when the old place is taken', async () => {
		await busyRequest();
		files.files.set('old.md', 'someone else');
		files.files.set('note.md', 'taken');
		const result = await log.undoLast(files);
		expect(files.files.get('old.md')).toBe('someone else');
		expect(files.files.get('old (restored).md')).toBe('old');
		expect(files.files.get('note.md')).toBe('taken');
		expect(files.files.get('P/moved.md')).toBe('one');
		expect(result.notes).toHaveLength(3);
	});

	it('undoes one request at a time and forgets a failed change', async () => {
		log.beginRequest('1');
		await log.record({ kind: 'create', path: 'a', content: '1' }, () => files.create('a', '1'));
		log.beginRequest('2');
		await expect(log.record({ kind: 'create', path: 'b', content: '1' }, () => Promise.reject(new Error('disk')))).rejects.toThrow('disk');
		log.beginRequest('3');
		await log.record({ kind: 'create', path: 'c', content: '1' }, () => files.create('c', '1'));
		await log.undoLast(files);
		expect([...files.files.keys()]).toEqual(['a']);
		await log.undoLast(files);
		expect(log.canUndo).toBe(false);
	});

	it('survives a damaged log', async () => {
		saved = '{oops';
		await log.load();
		expect(log.canUndo).toBe(false);
	});
});

describe('diffLines', () => {
	const show = (a: string, b: string) => diffLines(a, b).map((l) => ({ same: ' ', removed: '-', added: '+', gap: '~' })[l.kind] + l.text);
	it('shows changes with a little context', () => {
		expect(show('1\n2\n3\n4\n5\n6\n7\n8\n9', '1\n2\n3\n4\nX\n6\n7\n8\n9')).toEqual([' 3', ' 4', '-5', '+X', ' 6', ' 7']);
		expect(show('a\nb\nc\nd\ne\nf\ng\nh', 'A\nb\nc\nd\ne\nf\ng\nH')).toEqual(['-a', '+A', ' b', ' c', '~', ' f', ' g', '-h', '+H']);
		expect(show('', 'x\ny')).toEqual(['+x', '+y']);
		expect(show('x', '')).toEqual(['-x']);
	});
});
