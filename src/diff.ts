export interface DiffLine {
	kind: 'same' | 'removed' | 'added' | 'gap';
	text: string;
}

const CONTEXT_LINES = 2;
const MAX_TABLE_CELLS = 1_000_000;

/** A line diff that shows only the changed parts and a little around them. */
export function diffLines(before: string, after: string): DiffLine[] {
	const a = before === '' ? [] : before.split(/\r?\n/);
	const b = after === '' ? [] : after.split(/\r?\n/);
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;

	const lines: DiffLine[] = [
		...a.slice(0, start).map((text): DiffLine => ({ kind: 'same', text })),
		...diffMiddle(a.slice(start, a.length - end), b.slice(start, b.length - end)),
		...a.slice(a.length - end).map((text): DiffLine => ({ kind: 'same', text })),
	];
	return collapse(lines);
}

function diffMiddle(a: string[], b: string[]): DiffLine[] {
	const removed = (text: string): DiffLine => ({ kind: 'removed', text });
	const added = (text: string): DiffLine => ({ kind: 'added', text });
	if (a.length * b.length > MAX_TABLE_CELLS) return [...a.map(removed), ...b.map(added)];

	// common[i][j] is the longest common run of lines in a[i..] and b[j..].
	const width = b.length + 1;
	const common = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			common[i * width + j] =
				a[i] === b[j]
					? common[(i + 1) * width + j + 1]! + 1
					: Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ kind: 'same', text: a[i]! });
			i++;
			j++;
		} else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) out.push(removed(a[i++]!));
		else out.push(added(b[j++]!));
	}
	return [...out, ...a.slice(i).map(removed), ...b.slice(j).map(added)];
}

function collapse(lines: DiffLine[]): DiffLine[] {
	const keep = new Set<number>();
	lines.forEach((line, i) => {
		if (line.kind === 'same') return;
		for (let k = i - CONTEXT_LINES; k <= i + CONTEXT_LINES; k++) keep.add(k);
	});
	const out: DiffLine[] = [];
	lines.forEach((line, i) => {
		if (keep.has(i)) out.push(line);
		else if (out.length && out[out.length - 1]!.kind !== 'gap') out.push({ kind: 'gap', text: '' });
	});
	if (out[out.length - 1]?.kind === 'gap') out.pop();
	return out;
}
