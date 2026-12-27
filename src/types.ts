/** Shapes shared by the model adapters, the agent loop and the panel. */

export interface ToolCall {
	/** Set by OpenAI-compatible servers, which expect it back with the result. */
	id?: string;
	name: string;
	/** Null when the model produced arguments that are not a JSON object. */
	args: Record<string, unknown> | null;
	/** Data some servers (Gemini) need back unchanged with the call. */
	extra?: unknown;
}

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string;
	/** JPEG pictures as base64. */
	images?: string[];
	thinking?: string;
	toolCalls?: ToolCall[];
	toolName?: string;
	toolCallId?: string;
	/** The reply exactly as its server sent it, for servers that check it later. */
	raw?: { serverId: string; content: unknown };
}

export interface ToolSchema {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: {
			type: 'object';
			properties: Record<string, { type: string; description: string }>;
			required: string[];
		};
	};
}

export interface ModelInfo {
	serverId: string;
	name: string;
	/** False for models that can only make embeddings. */
	chat: boolean;
	tools: boolean;
	thinking: boolean;
	/** Whether it can see pictures. Missing if its server does not tell. */
	vision?: boolean;
	/** It thinks before every reply, and asking it not to only mixes the two. */
	alwaysThinks?: boolean;
	/** Installed, but its server is off. */
	asleep?: boolean;
	/** The size of a local model in bytes, if the server tells. */
	size?: number;
	/** Memory that each token of context takes, in bytes. */
	tokenBytes?: number;
	contextLength?: number;
	maxOutput?: number;
}

export interface ChatRequest {
	model: ModelInfo;
	messages: ChatMessage[];
	tools?: ToolSchema[];
	numCtx: number;
	/** The most tokens the reply may use. */
	maxTokens: number;
	think: boolean;
	/** JSON schema the reply must follow. */
	format?: object;
	signal: AbortSignal;
	onText?: (chunk: string) => void;
	onThinking?: (chunk: string) => void;
}

export interface ChatResult {
	content: string;
	thinking: string;
	toolCalls: ToolCall[];
	/** True when the reply was cut off because it hit the length limit. */
	truncated: boolean;
	raw?: ChatMessage['raw'];
	usage?: Usage;
}

/** Tokens, as counted by the server. */
export interface Usage {
	read: number;
	/** The part of them that was reused from the request before. */
	reused: number;
	written: number;
}

export interface ModelServer {
	id: string;
	name: string;
	url: string;
	/** True when requests stay on this computer. */
	local: boolean;
	listModels(): Promise<ModelInfo[]>;
	chat(request: ChatRequest): Promise<ChatResult>;
}

/** The server refused the request because the model cannot use tools. */
export class ToolsUnsupportedError extends Error {}

/** The server could not be reached at all. */
export class ServerOfflineError extends Error {}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
