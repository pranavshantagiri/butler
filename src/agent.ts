import { ChatMessage, ChatResult, ToolCall, ToolSchema } from './types';

/** The tool loop and history trimming. No Obsidian imports. */

export const MAX_ROUNDS = 15;
const TRIM_AT = 0.7;
const SHORTENED_RESULT_CHARS = 200;
const MIN_REPLY_TOKENS = 256;
const OLD_RESULT_CHARS = 600;
const OLD_ARGUMENT_CHARS = 300;
/** A picture takes about as much room as this much text. */
const IMAGE_CHARS = 5000;

export interface ToolOutcome {
	ok: boolean;
	text: string;
	/** The user said no. */
	rejected?: boolean;
}

export type StopReason = 'done' | 'stopped' | 'too-long' | 'too-many-rounds' | 'repeated-failure' | 'only-promised' | 'rejected';

export interface AgentOptions {
	systemPrompt: string;
	/** Earlier messages. New ones are added to this array as they happen. */
	history: ChatMessage[];
	tools: ToolSchema[];
	/** Context size in tokens. */
	context: number;
	signal: AbortSignal;
	chat(messages: ChatMessage[], maxTokens: number, onText: (chunk: string) => void): Promise<ChatResult>;
	execute(call: ToolCall): Promise<ToolOutcome>;
	/** Whether a change was already made or answered, so the model must not be pushed to act again. */
	settled?(): boolean;
	onText?(chunk: string): void;
	/** Called with each whole reply, before its tool calls run. */
	onReply?(content: string): void;
	/** Called when a reply only says what the model will do, before it is asked once more. */
	onRetry?(): void;
}

/** Said for the model, which would cost another request and sometimes claims that it was done. */
export const AFTER_REJECTION = 'You rejected this change, so I left everything as it was.';

const DO_IT_NOW = '\n\n(If this asks for a change, make it now by calling a tool. Do not only say that you will. If you need the text of a note, call read_note.)';

/**
 * Shortens files that were read or written for earlier requests. Sending them again
 * with every message is most of what a long chat costs, and the model can read them again.
 */
export function forgetOldFiles(history: ChatMessage[]): ChatMessage[] {
	const latest = history.map((m) => m.role).lastIndexOf('user');
	const latestImages = history.map((m) => Boolean(m.images?.length)).lastIndexOf(true);
	return history.map((original, i) => {
		let message = original;
		if (message.images && i !== latestImages) {
			const { images: _images, ...rest } = message;
			message = rest;
		}
		if (i >= latest) return message;
		if (message.role === 'tool' && message.content.length > OLD_RESULT_CHARS) {
			return { ...message, content: `${message.content.slice(0, OLD_RESULT_CHARS)}\n[The rest is left out. Read it again if you need it.]` };
		}
		const long = (value: unknown): value is string => typeof value === 'string' && value.length > OLD_ARGUMENT_CHARS;
		if (!message.toolCalls?.some((call) => Object.values(call.args ?? {}).some(long))) return message;
		// Without the raw copy, because that one still holds the whole text.
		const { raw: _raw, ...rest } = message;
		return {
			...rest,
			toolCalls: message.toolCalls.map((call) => ({
				...call,
				args: call.args && Object.fromEntries(Object.entries(call.args).map(([key, value]) => [key, long(value) ? `${value.slice(0, OLD_ARGUMENT_CHARS)} [the rest is left out]` : value])),
			})),
		};
	});
}

/** Whether a reply ends by saying that the work comes next, or gives up though a tool would help. */
export function onlyPromises(reply: string): boolean {
	const text = reply.trim().replace(/\u2019/g, "'");
	// A question waits for the user, and so does an offer.
	if (!text || text.endsWith('?')) return false;
	const sentences = text.split(/(?<=[.!:\u2026])\s+|\n+/).filter((s) => s && !/^(?:let me know|feel free|please let)\b/i.test(s));
	// Small models also give up at once, though a tool for it is there.
	if (sentences.length === 1 && /^(?:none of|no|there (?:is|are) no)\b.*\b(?:tools?|functions?)\b/i.test(text)) return true;
	// They also ask for the text of a note that they could read themselves.
	if (/\b(?:cannot|can't|unable to|do(?:es)? not have|don't have|without) (?:\w+ ){0,8}?(?:access|see|read|view|edit|modify|change)\b.*\b(?:notes?|text|content|file)\b/i.test(sentences[0] ?? '')) return true;
	const end = sentences.slice(-2);
	if (end.some((sentence) => /\blet's (?:proceed|start|begin|get started|move on|organi[sz]e|create|make|convert|turn|format|rewrite)\b/i.test(sentence) && !/\bif you\b/i.test(sentence))) return true;
	return end.some(
		(sentence) =>
			/\b(?:I'll|I will|I shall|I'm going to|I am going to|let me)\s+(?!not\b|never\b|know\b|be (?:happy|glad|able|here)\b|need\b|wait\b)/i.test(sentence) &&
			!/\b(?:if|once|when|whenever|unless|until|after) you\b|\bnext time\b/i.test(sentence),
	);
}

export async function runAgent(options: AgentOptions): Promise<StopReason> {
	const { history, tools, signal } = options;
	const failures = new Map<string, number>();
	let urged = false;
	let actedSince = false;
	const schemaTokens = tools.length ? estimateTokens(JSON.stringify(tools)) : 0;

	for (let round = 0; round < MAX_ROUNDS; round++) {
		if (signal.aborted) return 'stopped';
		const system: ChatMessage = { role: 'system', content: options.systemPrompt };
		const messages = trimHistory([system, ...forgetOldFiles(history)], Math.floor(options.context * TRIM_AT) - schemaTokens);
		if (urged) {
			const request = messages.map((m) => m.role).lastIndexOf('user');
			if (request >= 0) messages[request] = { ...messages[request]!, content: messages[request]!.content + DO_IT_NOW };
		}
		const room = options.context - schemaTokens - totalTokens(messages);

		let partial = '';
		let reply: ChatResult;
		try {
			reply = await options.chat(messages, Math.max(room, MIN_REPLY_TOKENS), (chunk) => {
				partial += chunk;
				options.onText?.(chunk);
			});
		} catch (error) {
			// Keep what the user already saw, so the next request makes sense.
			if (partial) history.push({ role: 'assistant', content: partial });
			if (signal.aborted) return 'stopped';
			throw error;
		}

		const written = reply.truncated || reply.toolCalls.length ? null : writtenCall(reply.content, tools);
		if (written) reply = { ...reply, content: '', toolCalls: [written], raw: undefined };

		// Small models often say what they will do and stop there. A change that was answered is not asked for again.
		const promised = tools.length > 0 && !options.settled?.() && !reply.truncated && !reply.toolCalls.length && onlyPromises(reply.content);
		if (promised && !urged) {
			urged = true;
			options.onReply?.(reply.content);
			options.onRetry?.();
			continue;
		}

		const calls = reply.truncated ? [] : reply.toolCalls.map((call) => ({ ...call, id: call.id || newCallId() }));
		history.push({
			role: 'assistant',
			content: reply.content,
			...(reply.thinking ? { thinking: reply.thinking } : {}),
			...(calls.length ? { toolCalls: calls } : {}),
			...(reply.raw && !reply.truncated ? { raw: reply.raw } : {}),
		});
		options.onReply?.(reply.content);
		if (reply.truncated) return 'too-long';
		if (!calls.length) return promised || (urged && !actedSince) ? 'only-promised' : 'done';
		actedSince = true;

		let stop: StopReason | null = null;
		for (const call of calls) {
			// Every call needs an answer in the history, even when it does not run.
			if (signal.aborted) stop = 'stopped';
			let outcome: ToolOutcome = { ok: false, text: 'Not run: the user stopped the request or rejected another change.' };
			if (!stop) {
				outcome = await options.execute(call);
				if (outcome.rejected) stop = 'rejected';
				else if (!outcome.ok) {
					const key = `${call.name} ${stableJson(call.args)}`;
					const count = (failures.get(key) ?? 0) + 1;
					failures.set(key, count);
					if (count >= 2) stop = 'repeated-failure';
				}
			}
			history.push({
				role: 'tool',
				content: outcome.text,
				toolName: call.name,
				...(call.id ? { toolCallId: call.id } : {}),
			});
		}
		if (signal.aborted) return 'stopped';
		if (stop === 'rejected') history.push({ role: 'assistant', content: AFTER_REJECTION });
		if (stop) return stop;
	}
	return 'too-many-rounds';
}

/** Reads a tool call that a small model wrote as its reply. Only a reply that is nothing else counts. */
export function writtenCall(reply: string, tools: ToolSchema[]): ToolCall | null {
	const wrapped = /^(?:<(tool|tool_call|function_call)>\s*([\s\S]*?)\s*<\/\1>|```(?:json)?\s*([\s\S]*?)\s*```|(\{[\s\S]*\}))$/.exec(reply.trim());
	const json = wrapped?.[2] ?? wrapped?.[3] ?? wrapped?.[4];
	if (!json) return null;
	try {
		const { name, arguments: args } = JSON.parse(json) as { name?: unknown; arguments?: unknown };
		if (typeof name !== 'string' || !tools.some((tool) => tool.function.name === name)) return null;
		return args && typeof args === 'object' && !Array.isArray(args) ? { name, args: args as Record<string, unknown> } : null;
	} catch {
		return null;
	}
}

/** Nine letters and digits, the strictest format any provider asks for. */
function newCallId(): string {
	const letters = 'abcdefghijklmnopqrstuvwxyz0123456789';
	return Array.from({ length: 9 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

function messageTokens(message: ChatMessage): number {
	let chars = message.content.length + (message.images?.length ?? 0) * IMAGE_CHARS;
	if (message.raw) chars = Math.max(chars, JSON.stringify(message.raw.content).length);
	else {
		chars += message.thinking?.length ?? 0;
		if (message.toolCalls) chars += JSON.stringify(message.toolCalls).length;
	}
	return Math.ceil(chars / 4) + 4;
}

function totalTokens(messages: ChatMessage[]): number {
	return messages.reduce((sum, message) => sum + messageTokens(message), 0);
}

/**
 * Returns a copy that fits the limit where possible. It shortens the oldest
 * tool results first, then drops the oldest turns, then the oldest tool rounds
 * of the current turn. The system prompt and latest request always stay.
 */
export function trimHistory(messages: ChatMessage[], limit: number): ChatMessage[] {
	const result = messages.map((message) => ({ ...message }));
	let total = totalTokens(result);
	if (total <= limit) return result;

	const lastTool = result.map((m) => m.role).lastIndexOf('tool');
	for (let i = 0; i < result.length && total > limit; i++) {
		const message = result[i]!;
		if (message.role !== 'tool' || i === lastTool || message.content.length <= SHORTENED_RESULT_CHARS) continue;
		const before = messageTokens(message);
		message.content = shorten(message.content, SHORTENED_RESULT_CHARS);
		total -= before - messageTokens(message);
	}

	const starts = (role: ChatMessage['role']) => result.flatMap((m, i) => (m.role === role ? [i] : []));
	while (total > limit) {
		const users = starts('user');
		if (users.length < 2) break;
		result.splice(users[0]!, users[1]! - users[0]!);
		total = totalTokens(result);
	}
	while (total > limit) {
		const latest = result.map((m) => m.role).lastIndexOf('user');
		const rounds = starts('assistant').filter((i) => i > latest);
		if (rounds.length < 2) break;
		result.splice(rounds[0]!, rounds[1]! - rounds[0]!);
		total = totalTokens(result);
	}
	if (total > limit) {
		// Only the newest results are left to cut.
		const tools = result.filter((m) => m.role === 'tool');
		for (const message of tools) {
			const over = total - limit;
			if (over <= 0) break;
			const before = messageTokens(message);
			message.content = shorten(message.content, Math.max(SHORTENED_RESULT_CHARS, message.content.length - over * 4 - 60));
			total -= before - messageTokens(message);
		}
	}
	return result;
}

function shorten(text: string, length: number): string {
	return text.length <= length ? text : `${text.slice(0, length)}\n[shortened to save space]`;
}
