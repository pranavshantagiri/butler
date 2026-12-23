/** Separates reasoning that a server leaves inside the reply. No Obsidian imports. */

const OPEN = '<think>';
const CLOSE = '</think>';

export class ThinkSplitter {
	content = '';
	thinking = '';
	private pending = '';
	private state: 'start' | 'thinking' | 'reply' = 'start';

	constructor(
		private readonly onText?: (chunk: string) => void,
		private readonly onThinking?: (chunk: string) => void,
	) {}

	add(chunk: string): void {
		this.pending += chunk;
		if (this.state === 'start') {
			const text = this.pending.trimStart();
			if (!text || (text.length < OPEN.length && OPEN.startsWith(text))) return;
			if (text.startsWith(OPEN)) {
				this.state = 'thinking';
				this.pending = text.slice(OPEN.length);
			} else {
				this.state = 'reply';
				this.pending = this.pending.replace(/^\s*\n/, '');
			}
		}
		if (this.state === 'thinking') {
			const end = this.pending.indexOf(CLOSE);
			if (end < 0) {
				// The end of the tag may still be on its way.
				const keep = Math.max(0, this.pending.length - CLOSE.length + 1);
				this.think(this.pending.slice(0, keep));
				this.pending = this.pending.slice(keep);
				return;
			}
			this.think(this.pending.slice(0, end));
			this.pending = this.pending.slice(end + CLOSE.length).trimStart();
			// Empty lines after the reasoning may come in a later piece.
			this.state = this.pending ? 'reply' : 'start';
		}
		if (this.state === 'reply' && this.pending) {
			this.content += this.pending;
			this.onText?.(this.pending);
			this.pending = '';
		}
	}

	/** Some servers send only the closing tag, so the reasoning is recognized at the end. */
	finish(): void {
		if (this.state === 'thinking') this.think(this.pending);
		else if (this.pending) {
			this.content += this.pending;
			this.onText?.(this.pending);
		}
		this.pending = '';
		// On a line of its own, so that a reply about the tag stays whole.
		const lone = /(?:^|\n)\s*<\/think>[ \t]*(?:\n|$)/.exec(this.content);
		if (lone && !this.content.slice(0, lone.index).includes(OPEN)) {
			this.thinking += this.content.slice(0, lone.index).trim();
			this.content = this.content.slice(lone.index + lone[0].length).trimStart();
		}
	}

	private think(text: string): void {
		if (!text) return;
		this.thinking += text;
		this.onThinking?.(text);
	}
}
