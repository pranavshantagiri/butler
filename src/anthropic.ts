import { errorFromPayload, requestJson, requestLines } from './http';
import { parseArgs } from './openai';
import { ChatMessage, ChatRequest, ChatResult, ModelInfo, ModelServer, ServerOfflineError } from './types';

const API_VERSION = '2026-10-21';
const LIST_TIMEOUT_MS = 10000;
const DEFAULT_MAX_OUTPUT = 16000;

type Block = Record<string, unknown> & { type: string };

interface StreamEvent {
	type?: string;
	index?: number;
	content_block?: Block;
	message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
	usage?: { output_tokens?: number };
	delta?: {
		type?: string;
		text?: string;
		thinking?: string;
		signature?: string;
		partial_json?: string;
		stop_reason?: string | null;
	};
}

export class AnthropicServer implements ModelServer {
	readonly id = 'anthropic';
	readonly name = 'Anthropic';
	readonly local = false;

	constructor(
		private readonly apiKey: string,
		readonly url = 'https://api.anthropic.com/v1',
	) {}

	private get headers(): Record<string, string> {
		return { 'x-api-key': this.apiKey, 'anthropic-version': API_VERSION };
	}

	async listModels(): Promise<ModelInfo[]> {
		const reply = (await requestJson(`${this.url}/models?limit=100`, {
			headers: this.headers,
			timeoutMs: LIST_TIMEOUT_MS,
		})) as { data?: { id: string; max_input_tokens?: number | null; max_tokens?: number | null }[] };
		return (reply.data ?? []).map((m) => ({
			serverId: this.id,
			name: m.id,
			chat: true,
			tools: true,
			thinking: true,
			vision: true,
			...(m.max_input_tokens ? { contextLength: m.max_input_tokens } : {}),
			...(m.max_tokens ? { maxOutput: m.max_tokens } : {}),
		}));
	}

	async chat(request: ChatRequest): Promise<ChatResult> {
		const result: ChatResult = { content: '', thinking: '', toolCalls: [], truncated: false };
		const blocks: Block[] = [];
		const inputs = new Map<number, string>();
		let finished = false;
		const system = request.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
		try {
			await requestLines(`${this.url}/messages`, {
				headers: this.headers,
				body: {
					model: request.model.name,
					max_tokens: Math.min(request.model.maxOutput ?? DEFAULT_MAX_OUTPUT, DEFAULT_MAX_OUTPUT),
					stream: true,
					// Reads what it already saw from a cache, at a fraction of the price.
					cache_control: { type: 'ephemeral' },
					messages: this.toMessages(request.messages),
					...(system ? { system } : {}),
					...(request.think ? { thinking: { type: 'adaptive', display: 'summarized' } } : {}),
					...(request.tools?.length
						? {
								tools: request.tools.map(({ function: f }) => ({
									name: f.name,
									description: f.description,
									input_schema: f.parameters,
								})),
							}
						: {}),
					...(request.format ? { output_config: { format: { type: 'json_schema', schema: request.format } } } : {}),
				},
				signal: request.signal,
				onLine: (line) => {
					if (!line.startsWith('data:')) return;
					const event = JSON.parse(line.slice(5)) as StreamEvent;
					const index = event.index ?? 0;
					const delta = event.delta;
					switch (event.type) {
						case 'error':
							throw new Error(errorFromPayload(event) ?? 'Anthropic reported an error.');
						case 'message_start': {
							const { input_tokens: fresh = 0, cache_read_input_tokens: reused = 0, cache_creation_input_tokens: stored = 0 } = event.message?.usage ?? {};
							result.usage = { read: fresh + reused + stored, reused, written: 0 };
							break;
						}
						case 'content_block_start':
							if (event.content_block) blocks[index] = { ...event.content_block };
							break;
						case 'content_block_delta': {
							const block = blocks[index];
							if (!block || !delta) break;
							if (delta.text) {
								block.text = `${(block.text as string) ?? ''}${delta.text}`;
								result.content += delta.text;
								request.onText?.(delta.text);
							}
							if (delta.thinking) {
								block.thinking = `${(block.thinking as string) ?? ''}${delta.thinking}`;
								result.thinking += delta.thinking;
								request.onThinking?.(delta.thinking);
							}
							if (delta.signature) block.signature = `${(block.signature as string) ?? ''}${delta.signature}`;
							if (delta.partial_json) inputs.set(index, (inputs.get(index) ?? '') + delta.partial_json);
							break;
						}
						case 'message_delta':
							if (result.usage) result.usage.written = event.usage?.output_tokens ?? 0;
							if (delta?.stop_reason === 'max_tokens' || delta?.stop_reason === 'model_context_window_exceeded') {
								result.truncated = true;
							}
							if (delta?.stop_reason === 'refusal' && !result.content) {
								throw new Error('The model declined to answer this request.');
							}
							break;
						case 'message_stop':
							finished = true;
							break;
					}
				},
			});
		} catch (error) {
			if (error instanceof ServerOfflineError) {
				throw new ServerOfflineError('Cannot reach Anthropic. Check your internet connection.');
			}
			throw error;
		}
		if (!finished) throw new Error('Anthropic closed the connection before the reply was complete.');
		blocks.forEach((block, index) => {
			if (block.type !== 'tool_use') return;
			const args = parseArgs(inputs.get(index) ?? '');
			block.input = args ?? {};
			result.toolCalls.push({ id: String(block.id), name: String(block.name), args });
		});
		// Signed thinking must go back unchanged. Empty text blocks are rejected.
		const content = blocks.filter((block) => block && !(block.type === 'text' && !block.text));
		if (content.length && !result.truncated) result.raw = { serverId: this.id, content };
		return result;
	}

	/** Tool results travel inside user messages, and neighbours of one role are joined. */
	private toMessages(messages: ChatMessage[]): { role: string; content: Block[] }[] {
		const out: { role: string; content: Block[] }[] = [];
		for (const message of messages) {
			if (message.role === 'system') continue;
			const role = message.role === 'assistant' ? 'assistant' : 'user';
			const content = this.toBlocks(message);
			if (!content.length) continue;
			const last = out[out.length - 1];
			if (last?.role === role) last.content.push(...content);
			else out.push({ role, content });
		}
		return out;
	}

	private toBlocks(message: ChatMessage): Block[] {
		if (message.role === 'tool') {
			return [{ type: 'tool_result', tool_use_id: message.toolCallId ?? '', content: message.content }];
		}
		if (message.raw?.serverId === this.id) return message.raw.content as Block[];
		const blocks: Block[] = (message.images ?? []).map((data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }));
		if (message.content.trim()) blocks.push({ type: 'text', text: message.content });
		for (const call of message.toolCalls ?? []) {
			blocks.push({ type: 'tool_use', id: call.id ?? '', name: call.name, input: call.args ?? {} });
		}
		return blocks;
	}
}
