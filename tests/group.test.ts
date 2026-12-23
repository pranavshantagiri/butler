import { describe, expect, it } from 'vitest';
import { groupByTag } from '../src/group';

const words = (text: string) => text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('## ')).sort();

describe('groupByTag', () => {
	it('moves entries with what belongs to them, and loses nothing', () => {
		const note = [
			'- [ ] Cosmos #books', '- [ ] Prep #college ', '\t- [ ] Algebra #hard', '- [ ] Buy milk', '- [x] Naruto #books/manga #fun',
			'- [ ] Peers #Books', '       Asha', '', '      and more', '- [ ] Dance #college', '',
		].join('\n');
		const { text, sections, several } = groupByTag(note);
		expect(text).toBe([
			'## books', '', '- [ ] Cosmos #books', '- [ ] Peers #Books', '       Asha', '', '      and more', '',
			'## books/manga', '', '- [x] Naruto #books/manga #fun', '',
			'## college', '', '- [ ] Prep #college ', '\t- [ ] Algebra #hard', '- [ ] Dance #college', '',
			'## No tag', '', '- [ ] Buy milk', '',
		].join('\n'));
		expect(words(text)).toEqual(words(note));
		expect([sections, several]).toEqual([4, 2]);
	});

	it('gives the same result when it runs again, and sorts in new lines', () => {
		const once = groupByTag('- a #x\n- b\n- c #y\n').text;
		expect(groupByTag(once).text).toBe(once);
		expect(groupByTag(`${once}- d #x\n`).text).toBe('## x\n\n- a #x\n- d #x\n\n## y\n\n- c #y\n\n## No tag\n\n- b\n');
	});

	it('keeps properties, line breaks, paragraphs and code together', () => {
		const note = '---\r\ntags: [a]\r\n---\r\nSome text\r\nover two lines #b\r\n\r\n```\r\n# not a heading\r\n\r\n- code #c\r\n```\r\n\r\n- item #b';
		const { text } = groupByTag(note);
		expect(text).toBe('---\r\ntags: [a]\r\n---\r\n\r\n## b\r\n\r\nSome text\r\nover two lines #b\r\n\r\n- item #b\r\n\r\n## No tag\r\n\r\n```\r\n# not a heading\r\n\r\n- code #c\r\n```');
		expect(words(text)).toEqual(words(note));
	});

	it('only counts real tags', () => {
		for (const text of ['- `a #b` c', '- see https://x.org/#part', '- issue #12', '- plain', '']) {
			expect(() => groupByTag(text), text).toThrow('no tags');
		}
	});

	it('leaves notes with their own headings alone', () => {
		expect(() => groupByTag('# Week\n- a #x\n## Later\n- b #x\n')).toThrow('own headings');
	});
});
