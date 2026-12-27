/** Turns tables drawn with lines, as terminals print them, into Markdown tables. No Obsidian imports. */

const BORDER = /^\s*(?:[┌┏╔╭├┣╠┝┞┟┠╞╟└┗╚╰][─━═┄┅┈┉╌╍┬┳╦┼╋╬╪╫┿╂┴┻╩╧╨╤╥]+[┐┓╗╮┤┫╣┥┨╡╢┘┛╝╯]|\+[-=+]+\+)\s*$/;
const ROW = /^\s*(?:[│┃║].*[│┃║]|\|.*\|)\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** The cells of a table, or null if it is a box or its rows do not match each other. */
function readRows(lines: string[]): string[][] | null {
	const groups: string[][][] = [];
	let afterBorder = true;
	for (const line of lines) {
		if (BORDER.test(line)) {
			afterBorder = true;
			continue;
		}
		const row = line.trim();
		const cells = row.slice(1, -1).split(row.startsWith('|') ? '|' : /[│┃║]/).map((cell) => cell.trim());
		if (afterBorder) groups.push([]);
		afterBorder = false;
		groups[groups.length - 1]!.push(cells);
	}
	const columns = groups[0]?.[0]?.length ?? 0;
	if (columns < 2 || groups.some((group) => group.some((cells) => cells.length !== columns))) return null;

	const merge = (parts: string[][]) => parts[0]!.map((_, i) => parts.map((cells) => cells[i]).filter(Boolean).join(' '));
	const full = (cells: string[]) => cells.every(Boolean);
	// A line between every row means that several lines of text are one wrapped row.
	if (groups.length > 2) return groups.flatMap((group, i) => (i > 0 && group.length > 1 && group.every(full) ? group : [merge(group)]));
	const rows: string[][] = groups.length === 2 ? [merge(groups[0]!)] : [];
	const start = rows.length;
	for (const cells of groups[groups.length - 1]!) {
		// Wrapped text continues below an empty first cell.
		if (!cells[0] && rows.length > start) rows.push(merge([rows.pop()!, cells]));
		else rows.push(cells);
	}
	return rows;
}

function toMarkdown(rows: string[][]): string[] {
	const line = (cells: string[]) => `| ${cells.map((cell) => cell.replace(/(?<!\\)\|/g, '\\|')).join(' | ')} |`;
	return [line(rows[0]!), line(rows[0]!.map(() => '---')), ...rows.slice(1).map(line)];
}

/** Replaces the drawn tables in some lines. */
function convert(lines: string[]): { lines: string[]; tables: number; other: boolean } {
	const out: string[] = [];
	let tables = 0;
	let other = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		let end = i;
		if (BORDER.test(line)) while (end + 1 < lines.length && (BORDER.test(lines[end + 1]!) || ROW.test(lines[end + 1]!))) end++;
		while (end > i && !BORDER.test(lines[end]!)) end--;
		const rows = end > i ? readRows(lines.slice(i, end + 1)) : null;
		if (!rows) {
			if (line.trim()) other = true;
			out.push(line);
			continue;
		}
		tables++;
		// Without empty lines around it, Markdown would join the table with the text.
		if (out.length && out[out.length - 1]!.trim()) out.push('');
		out.push(...toMarkdown(rows));
		if (lines[end + 1]?.trim()) out.push('');
		i = end;
	}
	return { lines: out, tables, other };
}

export function fixTables(text: string): { text: string; tables: number } {
	const newline = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	let tables = 0;
	let start = 0;
	const flush = (end: number) => {
		const part = convert(lines.slice(start, end));
		tables += part.tables;
		out.push(...part.lines);
	};
	for (let i = 0; i < lines.length; i++) {
		const mark = FENCE.exec(lines[i]!)?.[1];
		if (!mark) continue;
		const close = lines.findIndex((line, at) => at > i && line.trim().startsWith(mark));
		if (close < 0) break;
		flush(i);
		// A code block is unpacked only if it holds nothing but tables.
		const inside = convert(lines.slice(i + 1, close));
		if (inside.tables && !inside.other) {
			tables += inside.tables;
			if (out.length && out[out.length - 1]!.trim()) out.push('');
			out.push(...inside.lines);
			if (lines[close + 1]?.trim()) out.push('');
		} else out.push(...lines.slice(i, close + 1));
		start = close + 1;
		i = close;
	}
	flush(lines.length);
	return tables ? { text: out.join(newline), tables } : { text, tables: 0 };
}

/** Whether a message asks to make drawn tables proper, which needs no model. Questions about a table do not. */
export function wantsTables(message: string): boolean {
	const text = message.trim();
	return (
		/\btab(?:le|el)s?\b/i.test(text) &&
		/\b(?:org\w*i[sz]\w*|fix\w*|convert\w*|turn|format\w*|proper\w*|real|clean\w*|repair\w*|markdown|render\w*)\b/i.test(text) &&
		!/^(?:how|what|why|which|who|when|where|is|are|does|do)\b/i.test(text)
	);
}
