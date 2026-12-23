/** Finds the notes, folders and tags that a text mentions. No Obsidian imports. */

export interface Target {
	kind: 'note' | 'folder' | 'tag';
	/** A path, or a tag with its #. */
	to: string;
}

export interface Piece {
	text: string;
	target?: Target;
}

/** What the vault knows. Each returns null when there is no such thing. */
export interface Lookup {
	/** A path with folders or an extension. */
	path(path: string): Target | null;
	/** A name alone, such as Shopping or Tasks. */
	name(name: string): Target | null;
	tag(tag: string): Target | null;
}

const MAX_WORDS = 10;
const OPENERS = /^[("'“‘«[]+/;
const CLOSERS = /[)"'”’»\].,;:!?…]+$/;
const TAG = /^#[^\s#!"$%&'()*+,.:;<=>?@[\]^`{|}~\\]+/;

/** For text that is a name or path as a whole, such as `Tasks`. */
export function wholeTarget(text: string, lookup: Lookup): Target | null {
	const name = text.trim().replace(/(.)\/+$/, '$1');
	if (!name || name === '/') return null;
	if (name.startsWith('#')) return TAG.exec(name)?.[0] === name ? lookup.tag(name) : null;
	return lookup.path(name) ?? lookup.name(name);
}

/** Splits running text. Only paths, file names, tags and names in quotes count, not every word that is also a note. */
export function findLinks(text: string, lookup: Lookup): Piece[] {
	const words = [...text.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, text: m[0] }));
	const pieces: Piece[] = [];
	let done = 0;
	const add = (start: number, end: number, target: Target) => {
		if (start > done) pieces.push({ text: text.slice(done, start) });
		pieces.push({ text: text.slice(start, end), target });
		done = end;
	};
	for (let i = 0; i < words.length; i++) {
		const opener = OPENERS.exec(words[i]!.text)?.[0] ?? '';
		const start = words[i]!.start + opener.length;
		const tag = TAG.exec(text.slice(start, words[i]!.end))?.[0].replace(/\/+$/, '');
		const known = tag && lookup.tag(tag);
		if (known) {
			add(start, start + tag.length, known);
			continue;
		}
		// The longest match wins, because names can contain spaces.
		for (let last = Math.min(words.length, i + MAX_WORDS) - 1; last >= i; last--) {
			const closer = CLOSERS.exec(text.slice(start, words[last]!.end))?.[0] ?? '';
			const end = words[last]!.end - closer.length;
			const candidate = text.slice(start, end);
			if (!candidate || candidate.includes('\n')) continue;
			const quoted = /["'“‘«]$/.test(opener) && /^["'”’»]/.test(closer);
			const target = quoted ? wholeTarget(candidate, lookup) : /[^/]\/|\.\w+$/.test(candidate) ? lookup.path(candidate.replace(/\/+$/, '')) : null;
			if (!target) continue;
			add(start, end, target);
			i = last;
			break;
		}
	}
	if (done < text.length) pieces.push({ text: text.slice(done) });
	return pieces;
}
