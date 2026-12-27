import { expect, it } from 'vitest';
import { fixTables, wantsTables } from '../src/tables';

const table = ['| Type | What it does |', '| --- | --- |', '| look next | next setup |', '| a \\| b | long text that wraps |'];

it('turns a table with lines between all rows into Markdown and leaves the rest', () => {
	const drawn = `Commands
┌───────────┬──────────────┐
│   Type    │ What it does │
├───────────┼──────────────┤
│ look next │ next setup   │
├───────────┼──────────────┤
│ a | b     │ long text    │
│           │ that wraps   │
└───────────┴──────────────┘
After`;
	expect(fixTables(drawn)).toEqual({ text: ['Commands', '', ...table, '', 'After'].join('\n'), tables: 1 });
	expect(fixTables(drawn.replace(/\n/g, '\r\n')).text).toBe(['Commands', '', ...table, '', 'After'].join('\r\n'));
	expect(fixTables(fixTables(drawn).text).tables).toBe(0);
});

it('reads tables with one line under the header, also plain ones in a code block', () => {
	const ascii = ['+-----+-----+', '| A   | B   |', '+-----+-----+', '| 1   | one |', '| 2   | two |', '|     | too |', '+-----+-----+'];
	const markdown = ['| A | B |', '| --- | --- |', '| 1 | one |', '| 2 | two too |'].join('\n');
	expect(fixTables(ascii.join('\n')).text).toBe(markdown);
	expect(fixTables(['```', ...ascii, '```'].join('\n')).text).toBe(markdown);
	const mixed = ['```', 'psql> select', ...ascii, '```'].join('\n');
	expect(fixTables(mixed)).toEqual({ text: mixed, tables: 0 });
});

it('leaves boxes, uneven tables, unfinished tables and Markdown alone', () => {
	for (const text of ['┌────┐\n│ hi │\n└────┘', '┌──┬──┐\n│ a│ b│\n│ a│\n└──┴──┘', '┌──┬──┐\n│ a│ b│', '| a | b |\n| --- | --- |\n| 1 | 2 |', 'a + b\n---', '']) {
		expect(fixTables(text)).toEqual({ text, tables: 0 });
	}
});

it('knows when a message asks for a proper table', () => {
	const yes = ['orgaise it into a proper table', 'fix these tables', 'i want this organised, it was good as a table'];
	const no = ['what does the table say?', 'how do I format a table?', 'add a row to the table', 'fix the spelling', 'make the timetable real'];
	expect([...yes, ...no].filter(wantsTables)).toEqual(yes);
});
