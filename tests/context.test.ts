import { expect, it } from 'vitest';
import { addedChars, agentPreamble, buildRequest, systemPrompt } from '../src/context';

const base = { text: 'Do it', open: null, sameSelection: false, notes: [], undone: false, maxChars: 1000 };
const around = { today: 'Wednesday, 2026-12-23', dailyNote: 'Daily/2026-12-23.md', instructions: ' Use British English. ' };

it('sends the message alone when there is nothing to add', () => {
	expect(buildRequest(base)).toBe('Do it');
});

it('names the open note and sends a selection only once', () => {
	const open = { path: 'A.md', selection: 'pick me' };
	expect(buildRequest({ ...base, open: { path: 'A.md', selection: '' } })).toBe('<context>\nOpen note: A.md\n</context>\n\nDo it');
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

it('tells the date, the daily note and the instructions', () => {
	for (const text of [systemPrompt(true, around), systemPrompt(false, around), agentPreamble(around, [])]) {
		expect(text).toContain('Today is Wednesday, 2026-12-23.');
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
