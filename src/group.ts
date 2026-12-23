/** Sorts the lines of a note into one section for each tag. No Obsidian imports. */

const UNTAGGED = 'No tag';
const TAG = /(?:^|\s)#([^\s#!"$%&'()*+,.:;<=>?@[\]^`{|}~\\]+)/gu;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const FENCE = /^\s*(`{3,}|~{3,})/;

export interface Grouped {
	text: string;
	sections: number;
	/** Entries with more than one tag. They go under their first one. */
	several: number;
}

interface Entry {
	lines: string[];
	tags: string[];
}

/** Moves whole entries, with everything indented below them, and never changes their text. */
export function groupByTag(note: string): Grouped {
	const newline = note.includes('\r\n') ? '\r\n' : '\n';
	const lines = note.split(/\r?\n/);
	let start = 0;
	if (lines[0] === '---') {
		const end = lines.indexOf('---', 1);
		if (end > 0) start = end + 1;
	}

	const { entries, headings } = split(lines.slice(start));
	const groups = new Map<string, { name: string; entries: Entry[] }>();
	const rest: Entry[] = [];
	for (const entry of entries) {
		const [name] = entry.tags;
		if (!name) {
			rest.push(entry);
			continue;
		}
		const group = groups.get(name.toLowerCase());
		if (group) group.entries.push(entry);
		else groups.set(name.toLowerCase(), { name, entries: [entry] });
	}
	if (!groups.size) throw new Error('This note has no tags to group by.');

	// Headings from an earlier grouping are made again. The user's own ones carry meaning that would be lost.
	const ours = new Set([UNTAGGED.toLowerCase(), ...entries.flatMap((e) => e.tags.map((t) => t.toLowerCase()))]);
	if (headings.some((h) => !h.startsWith('## ') || !ours.has(h.slice(3).trim().toLowerCase()))) {
		throw new Error('This note already has its own headings, so its lines cannot be grouped without taking them apart.');
	}

	// A nested tag such as books/manga stands after books.
	const root = (tag: string) => tag.split('/')[0]!;
	const roots = [...new Set([...groups.keys()].map(root))];
	const sorted = [...groups].sort(([a], [b]) => roots.indexOf(root(a)) - roots.indexOf(root(b)) || Number(a !== root(a)) - Number(b !== root(b)));
	const sections = sorted.map(([, group]) => section(group.name, group.entries));
	if (rest.length) sections.push(section(UNTAGGED, rest));

	const top = lines.slice(0, start);
	const body = sections.map((s) => s.join('\n')).join('\n\n');
	const end = /\n$/.test(note) ? '\n' : '';
	return {
		text: `${top.length ? `${top.join('\n')}\n\n` : ''}${body}${end}`.replace(/\n/g, newline),
		sections: sections.length,
		several: entries.filter((e) => e.tags.length > 1).length,
	};
}

function section(name: string, entries: Entry[]): string[] {
	const lines = [`## ${name}`, ''];
	entries.forEach((entry, i) => {
		const listed = LIST_ITEM.test(entry.lines[0]!) && i > 0 && LIST_ITEM.test(entries[i - 1]!.lines[0]!);
		if (i > 0 && !listed) lines.push('');
		lines.push(...entry.lines);
	});
	return lines;
}

function split(lines: string[]): { entries: Entry[]; headings: string[] } {
	const entries: Entry[] = [];
	const headings: string[] = [];
	let current: Entry | null = null;
	let fence = '';
	let afterBlank = true;
	for (const line of lines) {
		const mark = FENCE.exec(line)?.[1];
		const inFence = fence !== '';
		if (!inFence && /^#{1,6}\s/.test(line)) {
			headings.push(line);
			current = null;
			afterBlank = true;
			continue;
		}
		const blank = !line.trim();
		const starts = !inFence && !blank && (!current || LIST_ITEM.test(line) || (afterBlank && !/^\s/.test(line)));
		if (starts) entries.push((current = { lines: [], tags: [] }));
		current?.lines.push(line);
		if (current && !inFence && !mark) {
			for (const [, tag] of line.replace(/`[^`]*`/g, '``').matchAll(TAG)) {
				// Obsidian does not count a number alone as a tag.
				const name = tag!.replace(/\/+$/, '');
				if (/[^\d/]/.test(name) && !current.tags.some((t) => t.toLowerCase() === name.toLowerCase())) current.tags.push(name);
			}
		}
		if (mark && !inFence) fence = mark;
		else if (mark && mark.startsWith(fence) && !line.trim().slice(mark.length).trim()) fence = '';
		afterBlank = blank;
	}
	for (const { lines: own } of entries) while (own.length > 1 && !own[own.length - 1]!.trim()) own.pop();
	return { entries, headings };
}
