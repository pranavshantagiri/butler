import { ChatMessage } from './types';

/** Keeps recent chats in one file. No Obsidian imports. */

const MAX_CHATS = 30;
const MAX_TOTAL_CHARS = 2_000_000;
const MAX_SAVED_RESULT_CHARS = 1500;
const MAX_TITLE_CHARS = 80;

export interface ChatItem {
	kind: 'user' | 'assistant' | 'notice' | 'error' | 'activity' | 'card';
	text: string;
	/** For cards: what kind of change it was. For messages: what was sent along. */
	label?: string;
	/** For cards: what the user answered. */
	result?: string;
	/** For cards: whether that let the change happen. */
	good?: boolean;
	/** For activities: the whole command. */
	detail?: string;
}

export interface Chat {
	id: string;
	updated: number;
	/** What the panel shows. */
	items: ChatItem[];
	/** What the model gets. */
	history: ChatMessage[];
}

export function chatTitle(chat: Chat): string {
	const first = chat.items.find((item) => item.kind === 'user')?.text ?? 'Chat';
	const line = first.replace(/\s+/g, ' ').trim();
	return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line;
}

/** Leaves out thinking, pictures and long tool results. The model can read a note again if it needs to. */
function compact(history: ChatMessage[]): ChatMessage[] {
	return history.map(({ thinking: _thinking, raw: _raw, images: _images, ...message }) =>
		message.role === 'tool' && message.content.length > MAX_SAVED_RESULT_CHARS
			? { ...message, content: `${message.content.slice(0, MAX_SAVED_RESULT_CHARS)}\n[shortened, read it again if needed]` }
			: message,
	);
}

export class ChatStore {
	private chats: Chat[] = [];
	private writing: Promise<void> = Promise.resolve();

	constructor(private readonly file: { read(): Promise<string | null>; write(text: string): Promise<void> }) {}

	async load(): Promise<void> {
		try {
			const saved = JSON.parse((await this.file.read()) ?? '[]') as Chat[];
			this.chats = saved.filter((chat) => chat.id && Array.isArray(chat.items) && Array.isArray(chat.history));
		} catch {
			// A damaged file only costs old chats.
			this.chats = [];
		}
	}

	/** The newest chat first. */
	list(): Chat[] {
		return [...this.chats];
	}

	/** Returns a copy, so that a running chat does not change the saved one. */
	get(id: string): Chat | null {
		const chat = this.chats.find((c) => c.id === id);
		return chat ? structuredClone(chat) : null;
	}

	save(chat: Chat): Promise<void> {
		const copy: Chat = structuredClone({ ...chat, history: compact(chat.history) });
		this.chats = [copy, ...this.chats.filter((c) => c.id !== chat.id)].slice(0, MAX_CHATS);
		let total = 0;
		this.chats = this.chats.filter((c, i) => (total += JSON.stringify(c).length) <= MAX_TOTAL_CHARS || i === 0);
		return this.write();
	}

	clear(): Promise<void> {
		this.chats = [];
		return this.write();
	}

	private write(): Promise<void> {
		const text = JSON.stringify(this.chats);
		this.writing = this.writing.catch(() => undefined).then(() => this.file.write(text));
		return this.writing;
	}
}
