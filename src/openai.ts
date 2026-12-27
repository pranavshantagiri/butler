import { errorFromPayload, HttpError, isLocalUrl, requestJson, requestLines } from './http';
import { isCloudModel } from './ollama';
import { ThinkSplitter } from './think';
import {
	ChatMessage,
	ChatRequest,
	ChatResult,
	ModelInfo,
	ModelServer,
	ServerOfflineError,
	ToolCall,
	ToolsUnsupportedError,
} from './types';

/** These understand the request to count tokens. Others may refuse it. */
const COUNTS_TOKENS = new Set(['lmstudio', 'llamacpp', 'openai', 'gemini', 'openrouter', 'groq', 'deepseek', 'xai']);

const LOCAL_LIST_TIMEOUT_MS = 2500;
const REMOTE_LIST_TIMEOUT_MS = 10000;

/** Listed by some services next to their chat models, but not able to chat. */
const NOT_CHAT = /embed|whisper|tts|dall-e|image|moderation|transcri|realtime|audio|sora|veo|imagen|rerank|guard|ocr/i;

interface StreamChunk {
	usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
	choices?: {
		delta?: {
			content?: string | null;
			reasoning_content?: string | null;
			reasoning?: string | null;
			tool_calls?: {
				index?: number;
				id?: string;
				function?: { name?: string; arguments?: string };
				extra_content?: unknown;
			}[];
		};
		finish_reason?: string | null;
	}[];
}

/** Any server with OpenAI-style endpoints: LM Studio, llama.cpp and most cloud services. */
export class OpenAiServer implements ModelServer {
	readonly url: string;
	readonly local: boolean;

	/** The address includes the version part, as in http://127.0.0.1:1234/v1. */
	constructor(
		readonly id: string,
		readonly name: string,
		url: string,
		private readonly apiKey = '',
	) {
		this.local = isLocalUrl(url);
		this.url = this.local && new URL(url).pathname === '/' ? `${url.replace(/\/$/, '')}/v1` : url;
	}

	private get headers(): Record<string, string> {
		return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
	}

	async listModels(): Promise<ModelInfo[]> {
		const reply = (await requestJson(`${this.url}/models`, {
			headers: this.headers,
			timeoutMs: this.local ? LOCAL_LIST_TIMEOUT_MS : REMOTE_LIST_TIMEOUT_MS,
		})) as { data?: { id: string; context_length?: number }[] };
		return (reply.data ?? [])
			.filter((m) => !this.local || !isCloudModel(m.id))
			.map((m) => {
				const chat = !NOT_CHAT.test(m.id);
				return {
					serverId: this.id,
					name: m.id,
					chat,
					// These servers do not report tool support, so assume it until one refuses.
					tools: chat,
					thinking: false,
					...(typeof m.context_length === 'number' ? { contextLength: m.context_length } : {}),
				};
			});
	}

	async chat(request: ChatRequest): Promise<ChatResult> {
		const { tools } = request;
		const result: ChatResult = { content: '', thinking: '', toolCalls: [], truncated: false };
		const calls = new Map<number, { id?: string; name: string; args: string; extra?: unknown }>();
		const reply = new ThinkSplitter(request.onText, request.onThinking);
		let finished = false;
		try {
			await requestLines(`${this.url}/chat/completions`, {
				body: {
					model: request.model.name,
					messages: request.messages.map((m) => this.toMessage(m)),
					stream: true,
					...(COUNTS_TOKENS.has(this.id) ? { stream_options: { include_usage: true } } : {}),
					// Cloud services disagree on these two, and their defaults are sensible.
					...(this.local ? { temperature: 0.2, max_tokens: request.maxTokens } : {}),
					...(tools?.length ? { tools } : {}),
					...(request.format
						? {
								response_format: {
									type: 'json_schema',
									json_schema: { name: 'reply', strict: true, schema: request.format },
								},
							}
						: {}),
				},
				headers: this.headers,
				signal: request.signal,
				onLine: (line) => {
					if (!line.startsWith('data:')) return;
					const data = line.slice(5).trim();
					if (data === '[DONE]') {
						finished = true;
						return;
					}
					const chunk = JSON.parse(data) as StreamChunk;
					const error = errorFromPayload(chunk);
					if (error) throw new Error(error);
					if (chunk.usage) {
						const { prompt_tokens: read = 0, completion_tokens: written = 0, prompt_tokens_details: details } = chunk.usage;
						result.usage = { read, reused: details?.cached_tokens ?? 0, written };
					}
					const choice = chunk.choices?.[0];
					if (!choice) return;
					const thinking = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
					if (thinking) {
						result.thinking += thinking;
						request.onThinking?.(thinking);
					}
					const content = choice.delta?.content;
					if (content) {
						reply.add(content);
					}
					for (const part of choice.delta?.tool_calls ?? []) {
						const index = part.index ?? 0;
						const call = calls.get(index) ?? { name: '', args: '' };
						if (part.id) call.id = part.id;
						// The name arrives once, the arguments in pieces.
						if (part.function?.name) call.name = part.function.name;
						call.args += part.function?.arguments ?? '';
						if (part.extra_content) call.extra = part.extra_content;
						calls.set(index, call);
					}
					if (choice.finish_reason) {
						finished = true;
						result.truncated = choice.finish_reason === 'length';
					}
				},
			});
		} catch (error) {
			if (error instanceof ServerOfflineError) {
				throw new ServerOfflineError(
					this.local
						? `${this.name} is not running at ${this.url}. Start it, then try again.`
						: `Cannot reach ${this.name}. Check your internet connection.`,
				);
			}
			if (tools?.length && error instanceof HttpError && /\btools?\b|jinja/i.test(error.message)) {
				throw new ToolsUnsupportedError(error.message);
			}
			throw error;
		}
		if (!finished) throw new Error(`${this.name} closed the connection before the reply was complete.`);
		reply.finish();
		result.content = reply.content;
		result.thinking += reply.thinking;
		result.toolCalls = [...calls.entries()]
			.sort(([a], [b]) => a - b)
			.map(([, call]) => ({
				...(call.id ? { id: call.id } : {}),
				name: call.name,
				args: parseArgs(call.args),
				...(call.extra ? { extra: call.extra } : {}),
			}));
		return result;
	}

	private toMessage(message: ChatMessage): object {
		if (message.role === 'tool') {
			return { role: 'tool', content: message.content, tool_call_id: message.toolCallId ?? '' };
		}
		// DeepSeek wants its reasoning back. Other cloud services reject the field.
		const sendThinking = message.thinking && (this.local || this.id === 'deepseek');
		return {
			role: message.role,
			content: message.images?.length
				? [{ type: 'text', text: message.content }, ...message.images.map((data) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data}` } }))]
				: message.content,
			...(sendThinking ? { reasoning_content: message.thinking } : {}),
			...(message.toolCalls?.length
				? {
						tool_calls: message.toolCalls.map((call) => ({
							id: call.id ?? '',
							type: 'function',
							function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
							...(call.extra ? { extra_content: call.extra } : {}),
						})),
					}
				: {}),
		};
	}
}

export function parseArgs(text: string): ToolCall['args'] {
	if (!text.trim()) return {};
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}
