import { expect, it } from 'vitest';
import { addedChars, agentPreamble, buildRequest, namedNotes, systemPrompt } from '../src/context';

const base = { text: 'Do it', today: 'Wednesday, 2026-12-23', open: null, sameSelection: false, sameText: false, notes: [], undone: false, maxChars: 1000 };
const around = { dailyNote: 'Daily/2026-12-23.md', instructions: ' Use British English. ' };

it('always tells the date next to the message', () => {
	expect(buildRequest(base)).toBe('<context>\nToday is Wednesday, 2026-12-23.\n</context>\n\nDo it');
});

it('names the open note and sends a selection only once', () => {
	const open = { path: 'A.md', selection: 'pick me' };
	expect(buildRequest({ ...base, open: { path: 'A.md', selection: '' } })).toContain('Open note: A.md\n</context>\n\nDo it');
	const whole = { path: 'A.md', selection: '', text: 'all of it' };
	expect(buildRequest({ ...base, open: whole })).toContain('<note>\nall of it\n</note>');
	expect(buildRequest({ ...base, open: { path: 'A.md', selection: '', textLeftOut: true } })).toContain('Use read_note');
	expect(buildRequest({ ...base, open: whole, sameText: true })).not.toContain('all of it');
	expect(buildRequest({ ...base, open })).toContain('<selection>\npick me\n</selection>');
	const again = buildRequest({ ...base, open, sameSelection: true });
	expect(again).not.toContain('pick me');
	expect(again).toContain('same text as before');
});

it('keeps added text within the limit and shares it between notes', () => {
	const notes = [{ path: 'long.md', text: 'x'.repeat(5000) }, { path: 'short.md', text: 'all of this' }];
	const request = buildRequest({ ...base, notes });
	expect(request.length).toBeLessThan(1300);
	expect(request).toContain('cut off here');
	expect(request).toContain('all of this');
	expect(buildRequest({ ...base, notes: [{ path: 'B.md' }] })).toContain('Note to use: B.md');
	expect(addedChars(4096)).toBeLessThan(4096 * 4 * 0.31);
	expect(addedChars(1_000_000)).toBe(40_000);
});

it('points out notes that the message names', () => {
	const paths = ['Shopping.md', 'Notes/Meeting notes.md', 'Books/Reading list 2026.md', 'Notes.md', '日记.md', 'a.md'];
	expect(namedNotes('Add bread to my shopping list', paths)).toEqual(['Shopping.md']);
	expect(namedNotes('what did the meetings say?', paths)).toEqual(['Notes/Meeting notes.md']);
	expect(namedNotes('my 2026 reading list', paths)).toEqual(['Books/Reading list 2026.md']);
	expect(namedNotes('change this note', paths)).toEqual([]);
	expect(namedNotes('you see the lines under the commands', ['Films/The stalker.md', 'to-do and notes.md', 'what is wt.md'])).toEqual([]);
	expect(namedNotes(`shopping ${'long text '.repeat(40)}`, paths)).toEqual([]);
	expect(namedNotes('plan', Array.from({ length: 9 }, (_, i) => `${i}/Plan.md`))).toHaveLength(5);
	expect(buildRequest({ ...base, named: ['Shopping.md'], namedText: 'Milk' })).toContain('<note path="Shopping.md">\nMilk\n</note>');
	expect(buildRequest({ ...base, named: ['Shopping.md'] })).toContain('not the open one: Shopping.md');
});

it('tells the daily note and the instructions', () => {
	for (const text of [systemPrompt(true, around), systemPrompt(false, around), agentPreamble(around, [])]) {
		expect(text).toContain('Daily/2026-12-23.md');
		expect(text).toContain('Use British English.');
	}
	expect(systemPrompt(true, { ...around, dailyNote: '', instructions: '' })).not.toMatch(/daily note|own instructions/);
});

it('tells an agent what was said before', () => {
	const text = agentPreamble(around, [
		{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi' }, { role: 'tool', content: 'secret file' },
	]);
	expect(text).toContain('User: Hello\n\nAssistant: Hi');
	expect(text).not.toContain('secret file');
	expect(agentPreamble(around, [{ role: 'user', content: 'y'.repeat(50_000) }]).length).toBeLessThan(9000);
});
