import { expect, it } from 'vitest';
import { findLinks, Lookup, wholeTarget } from '../src/links';

const notes = ['Tasks/TickTick.md', 'My notes/Trip to Rome.md', 'Shopping.md'];
const folders = ['Tasks', 'My notes'];
const lookup: Lookup = {
	path: (p) => {
		const note = notes.find((n) => n === p || n === `${p}.md`);
		return note ? { kind: 'note', to: note } : folders.includes(p) ? { kind: 'folder', to: p } : null;
	},
	name: (n) => (n === 'TickTick' ? { kind: 'note', to: notes[0]! } : null),
	tag: (t) => (['#books', '#books/manga'].includes(t) ? { kind: 'tag', to: t } : null),
};
const links = (text: string) => {
	const pieces = findLinks(text, lookup);
	expect(pieces.map((p) => p.text).join('')).toBe(text);
	return pieces.filter((p) => p.target).map((p) => `${p.text}=${p.target!.kind}:${p.target!.to}`);
};

it('links paths, folders and tags in running text', () => {
	expect(links('Read Tasks/TickTick.md, then Tasks/ (see #books/manga).')).toEqual([
		'Tasks/TickTick.md=note:Tasks/TickTick.md', 'Tasks/=folder:Tasks', '#books/manga=tag:#books/manga',
	]);
	expect(links('Moved Shopping.md → My notes/Trip to Rome.md')).toEqual(['Shopping.md=note:Shopping.md', 'My notes/Trip to Rome.md=note:My notes/Trip to Rome.md']);
	expect(links('The folder "Tasks" holds “TickTick”.')).toEqual(['Tasks=folder:Tasks', 'TickTick=note:Tasks/TickTick.md']);
});

it('leaves everything else alone', () => {
	expect(links('Tasks and TickTick are words. See https://x.org/Tasks/TickTick.md, #unknown, issue #12, Nope/None.md, / and "".')).toEqual([]);
	expect(links('')).toEqual([]);
});

it('takes a name in code or bold as a whole', () => {
	expect(wholeTarget('Tasks/', lookup)?.kind).toBe('folder');
	expect(wholeTarget('TickTick', lookup)?.to).toBe('Tasks/TickTick.md');
	expect(wholeTarget('#books', lookup)?.kind).toBe('tag');
	for (const text of ['/', '', '# books', 'npm test']) expect(wholeTarget(text, lookup), text).toBeNull();
});
