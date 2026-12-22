/**
 * Splits a reply into lines and simple formatting. Images and web links stay
 * plain text on purpose: loading one could send note content to its address.
 * No Obsidian imports.
 */

export interface Part {
	kind: 'text' | 'bold' | 'italic' | 'code' | 'note';
	text: string;
}

export interface Line {
	kind: 'text' | 'heading' | 'item' | 'quote' | 'code' | 'gap';
	/** Nesting of a list item. */
	depth: number;
	/** What stands before a list item. */
	marker: string;
	parts: Part[];
}

/** The extra character asks for a plain symbol, not an emoji. */
const TICKED = '☑\uFE0E';

const INLINE = /`([^`\n]+)`|\*\*(\S(?:[^\n]*?\S)?)\*\*|\[\[([^\][\n]+)\]\]|(?<![\w*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\w*])/g;

export function parseInline(text: string): Part[] {
	const parts: Part[] = [];
	let end = 0;
	for (const match of text.matchAll(INLINE)) {
		if (match.index > end) parts.push({ kind: 'text', text: text.slice(end, match.index) });
		const [whole, code, bold, note, italic] = match;
		if (code !== undefined) parts.push({ kind: 'code', text: code });
		else if (bold !== undefined) parts.push({ kind: 'bold', text: bold });
		else if (note !== undefined) parts.push({ kind: 'note', text: note });
		else parts.push({ kind: 'italic', text: italic ?? '' });
		end = match.index + whole.length;
	}
	if (end < text.length) parts.push({ kind: 'text', text: text.slice(end) });
	return parts;
}

export function parseReply(text: string): Line[] {
	const lines: Line[] = [];
	const add = (kind: Line['kind'], content = '', depth = 0, marker = '') =>
		lines.push({ kind, depth, marker, parts: kind === 'code' ? [{ kind: 'text', text: content }] : parseInline(content) });
	let fence = '';
	let code: string[] = [];
	for (const line of text.trimEnd().split(/\r?\n/)) {
		const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (mark?.[1]?.startsWith(fence) && !mark[2]?.trim()) {
				add('code', code.join('\n'));
				fence = '';
				code = [];
			} else code.push(line);
			continue;
		}
		if (mark?.[1]) {
			fence = mark[1];
			continue;
		}
		if (!line.trim()) {
			if (lines.length && lines[lines.length - 1]?.kind !== 'gap') add('gap');
			continue;
		}
		const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
		const item = /^(\s*)([-*+]|\d{1,3}[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
		const quote = /^>\s?(.*)$/.exec(line);
		if (heading) add('heading', heading[1]);
		else if (item) {
			const [, indent = '', bullet = '', box, content = ''] = item;
			const depth = Math.min(4, Math.floor(indent.replace(/\t/g, '  ').length / 2));
			add('item', content, depth, box !== undefined ? (box === ' ' ? '☐' : TICKED) : /\d/.test(bullet) ? bullet : '•');
		} else if (quote) add('quote', quote[1]);
		else add('text', line);
	}
	// A reply that is still arriving may have an open code block.
	if (fence) add('code', code.join('\n'));
	return lines;
}
