import { errorFromPayload, HttpError, requestJson, requestLines } from './http';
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

const LIST_TIMEOUT_MS = 2500;
const SHOW_TIMEOUT_MS = 10000;

/** Ollama runs these on someone else's computer, so they are hidden unless allowed. */
export function isCloudModel(name: string): boolean {
	return /[-:]cloud$/i.test(name);
}

interface OllamaChunk {
	message?: {
		content?: string;
		thinking?: string;
		tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
	};
	done?: boolean;
	done_reason?: string;
	prompt_eval_count?: number;
	eval_count?: number;
}

/** How much memory a model needs for each token it keeps in mind, or undefined if its file does not say. */
function tokenBytes(info: Record<string, unknown>): number | undefined {
	const value = (end: string): number | undefined => {
		const found = Object.entries(info).find(([key]) => key.endsWith(end))?.[1];
		return typeof found === 'number' ? found : undefined;
	};
	const layers = value('.block_count');
	const heads = value('.attention.head_count');
	const length = value('.embedding_length');
	const keys = value('.attention.head_count_kv') ?? heads;
	const perHead = value('.attention.key_length') ?? (length && heads ? length / heads : undefined);
	// Keys and values, two bytes each.
	return layers && keys && perHead ? layers * keys * perHead * 4 : undefined;
}

export class OllamaServer implements ModelServer {
	readonly id = 'ollama';
	readonly name = 'Ollama';
	readonly local = true;

	constructor(
		readonly url: string,
		private readonly showCloud = false,
	) {}

	async listModels(): Promise<ModelInfo[]> {
		const reply = (await requestJson(`${this.url}/api/tags`, { timeoutMs: LIST_TIMEOUT_MS })) as {
			models?: { name: string; size?: number; remote_host?: string }[];
		};
		const local = (reply.models ?? []).filter((m) => this.showCloud || (!isCloudModel(m.name) && !m.remote_host));
		return Promise.all(local.map((m) => this.describe(m.name, m.remote_host ? undefined : m.size)));
	}

	async isUp(): Promise<boolean> {
		try {
			await requestJson(`${this.url}/api/version`, { timeoutMs: LIST_TIMEOUT_MS });
			return true;
		} catch {
			return false;
		}
	}

	/** Turns texts into numbers that are close when the texts are about the same thing. */
	async embed(model: string, input: string[], signal: AbortSignal): Promise<number[][]> {
		const reply = (await requestJson(`${this.url}/api/embed`, { body: { model, input, truncate: true, keep_alive: '10m' }, signal })) as { embeddings?: number[][] };
		if (reply.embeddings?.length !== input.length) throw new Error(`${model} did not answer as expected.`);
		return reply.embeddings;
	}

	/** Downloads a model, and tells how much of it is there. */
	async pull(model: string, signal: AbortSignal, onProgress: (share: number) => void): Promise<void> {
		await requestLines(`${this.url}/api/pull`, {
			body: { model, stream: true },
			signal,
			onLine: (line) => {
				const chunk = JSON.parse(line) as { total?: number; completed?: number };
				const error = errorFromPayload(chunk);
				if (error) throw new Error(error);
				if (chunk.total && chunk.total > 1e6) onProgress((chunk.completed ?? 0) / chunk.total);
			},
		});
	}

	private async describe(name: string, size?: number): Promise<ModelInfo> {
		const info: ModelInfo = { serverId: this.id, name, chat: true, tools: false, thinking: false, size };
		try {
			const show = (await requestJson(`${this.url}/api/show`, {
				body: { model: name },
				timeoutMs: SHOW_TIMEOUT_MS,
			})) as { capabilities?: string[]; template?: string; model_info?: Record<string, unknown> };
			const capabilities = show.capabilities;
			if (capabilities) {
				info.chat = capabilities.includes('completion');
				info.tools = capabilities.includes('tools');
				info.thinking = capabilities.includes('thinking');
				info.vision = capabilities.includes('vision');
				// Its template opens the reasoning without looking at the switch for it.
				if (info.thinking && show.template?.includes('<think>') && !/\.Think\b/.test(show.template)) info.alwaysThinks = true;
			}
			const length = Object.entries(show.model_info ?? {}).find(([key]) => key.endsWith('.context_length'));
			if (typeof length?.[1] === 'number') info.contextLength = length[1];
			info.tokenBytes = tokenBytes(show.model_info ?? {});
		} catch {
			// Still list the model. Without details it is treated as chat only.
		}
		return info;
	}

	async chat(request: ChatRequest): Promise<ChatResult> {
		const { model, tools, signal } = request;
		const result: ChatResult = { content: '', thinking: '', toolCalls: [], truncated: false };
		const reply = new ThinkSplitter(request.onText, request.onThinking);
		let finished = false;
		try {
			await requestLines(`${this.url}/api/chat`, {
				body: {
					model: model.name,
					messages: request.messages.map(toOllamaMessage),
					stream: true,
					keep_alive: '10m',
					options: {
						num_ctx: effectiveContext(request.numCtx, model),
						num_predict: request.maxTokens,
						temperature: 0.2,
					},
					...(tools?.length ? { tools } : {}),
					...(model.thinking ? { think: request.think || model.alwaysThinks === true } : {}),
					...(request.format ? { format: request.format } : {}),
				},
				signal,
				onLine: (line) => {
					const chunk = JSON.parse(line) as OllamaChunk;
					const error = errorFromPayload(chunk);
					if (error) throw new Error(error);
					const { content, thinking, tool_calls: calls } = chunk.message ?? {};
					if (thinking) {
						result.thinking += thinking;
						request.onThinking?.(thinking);
					}
					if (content) {
						reply.add(content);
					}
					for (const call of calls ?? []) result.toolCalls.push(fromOllamaCall(call));
					if (chunk.done) {
						finished = true;
						if (chunk.eval_count !== undefined) result.usage = { read: chunk.prompt_eval_count ?? 0, reused: 0, written: chunk.eval_count };
						result.truncated = chunk.done_reason === 'length';
					}
				},
			});
		} catch (error) {
			if (error instanceof ServerOfflineError) {
				throw new ServerOfflineError(`Ollama is not running at ${this.url}. Start it, then try again.`);
			}
			if (tools?.length && error instanceof HttpError && /does not support tools/i.test(error.message)) {
				throw new ToolsUnsupportedError(error.message);
			}
			throw error;
		}
		if (!finished) throw new Error('Ollama closed the connection before the reply was complete.');
		reply.finish();
		result.content = reply.content;
		result.thinking += reply.thinking;
		return result;
	}
}

export function effectiveContext(setting: number, model: ModelInfo): number {
	return model.contextLength ? Math.min(setting, model.contextLength) : setting;
}

function fromOllamaCall(call: { id?: string; function?: { name?: string; arguments?: unknown } }): ToolCall {
	const args = call.function?.arguments;
	return {
		...(call.id ? { id: call.id } : {}),
		name: call.function?.name ?? '',
		args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null,
	};
}

function toOllamaMessage(message: ChatMessage): object {
	return {
		role: message.role,
		content: message.content,
		...(message.images?.length ? { images: message.images } : {}),
		...(message.thinking ? { thinking: message.thinking } : {}),
		...(message.toolCalls?.length
			? {
					tool_calls: message.toolCalls.map((call) => ({
						...(call.id ? { id: call.id } : {}),
						function: { name: call.name, arguments: call.args ?? {} },
					})),
				}
			: {}),
		...(message.toolName ? { tool_name: message.toolName } : {}),
		...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
	};
}
