/** Turns lines into lists without a model, which is instant and exact. No Obsidian imports. */

export type ListKind = 'checklist' | 'bullets' | 'numbers';

const WHAT = '(?:this|these|it|that|them|those|all of (?:this|it|them)|(?:the|this|these|my|each|every) (?:selected |selection |whole )?(?:text|lines?|items?|selection|list|points?))';
const REQUEST = new RegExp(
	`^(?:(?:can|could|would) you |please |just )*(?:make|turn|convert|change|format|put|write)(?: me)? ${WHAT}(?: (?:into|in|to|as|be))?(?: an?| the)?(?: proper| simple| nice)? (?:` +
		'(?<checklist>check ?-?lists?|check ?boxes|to-?dos?(?: ?-?list)?|to do list|task ?lists?|tasks)|' +
		'(?<bullets>bullets?|bullet(?:ed)?[ -]?(?:lists?|points?))|' +
		'(?<numbers>numbered lists?|numbers|ordered lists?)' +
		')(?: please)?[.!?]*$',
	'i',
);

/** What kind of list a message asks for, if it asks for nothing else. */
export function wantsList(message: string): ListKind | null {
	const groups = REQUEST.exec(message.trim().replace(/\s+/g, ' '))?.groups;
	return (['checklist', 'bullets', 'numbers'] as const).find((kind) => groups?.[kind]) ?? null;
}

/** Whether a message asks to group the open note by tag, and nothing else. */
export function wantsGroups(message: string): boolean {
	return /^(?:(?:can|could|would) you |please )*(?:group|sort|organi[sz]e) (?:this|it|this note|the note|these|these tasks|this file) by (?:the |its |their )?tags?(?: please)?[.!?]*$/i.test(message.trim());
}

/** Marks every line that is not empty, and replaces the marks it had. */
export function toList(text: string, kind: ListKind): string {
	const counts = new Map<number, number>();
	return text
		.split('\n')
		.map((line) => {
			const [, indent = '', box, rest = ''] = /^(\s*)(?:(?:[-*+]|\d+[.)])\s+)?(\[.\]\s+)?(.*)$/.exec(line) ?? [];
			if (!rest.trim()) return line;
			for (const depth of counts.keys()) if (depth > indent.length) counts.delete(depth);
			const count = (counts.get(indent.length) ?? 0) + 1;
			counts.set(indent.length, count);
			// A task that was ticked stays ticked.
			const mark = kind === 'checklist' ? `- ${box ?? '[ ] '}` : kind === 'bullets' ? '- ' : `${count}. `;
			return indent + mark + rest.trimEnd();
		})
		.join('\n');
}
