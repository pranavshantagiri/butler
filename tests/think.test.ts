import { expect, it } from 'vitest';
import { ThinkSplitter } from '../src/think';

function split(text: string, size: number) {
	let shown = '';
	let thought = '';
	const splitter = new ThinkSplitter((c) => (shown += c), (c) => (thought += c));
	for (let i = 0; i < text.length; i += size) splitter.add(text.slice(i, i + size));
	splitter.finish();
	return { content: splitter.content, thinking: splitter.thinking, shown, thought };
}

it('separates tagged reasoning, however the text is cut', () => {
	for (const size of [1, 3, 7, 1000]) {
		expect(split('\n<think>\nHmm < 3\n</think>\n\nIt is 4200.', size)).toEqual({
			content: 'It is 4200.', thinking: '\nHmm < 3\n', shown: 'It is 4200.', thought: '\nHmm < 3\n',
		});
		expect(split('Plain <b> answer', size).shown).toBe('Plain <b> answer');
		expect(split('<think>cut off', size)).toMatchObject({ content: '', thinking: 'cut off' });
		expect(split('<thin', size).content).toBe('<thin');
	}
});

it('recognizes reasoning that has only a closing tag', () => {
	expect(split('Okay, let me see.\n</think>\n\n4200 euros', 5)).toMatchObject({ content: '4200 euros', thinking: 'Okay, let me see.' });
	expect(split('`</think>` closes it.', 5).content).toBe('`</think>` closes it.');
	expect(split('Write `<think>` and `</think>` around it.', 5).content).toBe('Write `<think>` and `</think>` around it.');
});
