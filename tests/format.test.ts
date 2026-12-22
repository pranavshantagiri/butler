import { expect, it } from 'vitest';
import { parseInline, parseReply } from '../src/format';

const plain = (text: string) => parseReply(text).map((l) => `${l.kind}${l.depth || ''}:${l.marker}${l.parts.map((p) => p.text).join('')}`);

it('recognizes simple formatting', () => {
	expect(parseInline('a **b c** `d*e*` [[Notes/F]] *g*.').map((p) => `${p.kind}:${p.text}`)).toEqual([
		'text:a ', 'bold:b c', 'text: ', 'code:d*e*', 'text: ', 'note:Notes/F', 'text: ', 'italic:g', 'text:.',
	]);
	expect(parseInline('2 * 3 * 4 and a*b*c')).toEqual([{ kind: 'text', text: '2 * 3 * 4 and a*b*c' }]);
});

it('keeps images and web links as plain text', () => {
	const text = '![x](https://evil.example/?q=secret) [y](https://evil.example) <img src=x>';
	expect(parseInline(text)).toEqual([{ kind: 'text', text }]);
});

it('splits replies into headings, lists and code', () => {
	expect(plain('## Plan\n\n\n1. One\n  - [x] two\n- three\n> four\n```js\n# five\n\n- six\n```\nend')).toEqual([
		'heading:Plan', 'gap:', 'item:1.One', 'item1:☑\uFE0Etwo', 'item:•three', 'quote:four', 'code:# five\n\n- six', 'text:end',
	]);
	expect(plain('```\nstill arriving')).toEqual(['code:still arriving']);
	expect(plain('')).toEqual([]);
});
