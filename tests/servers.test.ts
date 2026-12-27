import * as http from 'http';
import { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicServer } from '../src/anthropic';
import { checkLocalUrl, checkServerUrl } from '../src/http';
import { OllamaServer } from '../src/ollama';
import { OpenAiServer } from '../src/openai';
import { ChatRequest, ModelInfo, ServerOfflineError, ToolsUnsupportedError } from '../src/types';

let server: http.Server | undefined;
let bodies: Record<string, unknown>[] = [];

async function serve(handler: (url: string, res: http.ServerResponse, body: Record<string, unknown>) => void) {
	bodies = [];
	server = http.createServer((req, res) => {
		let text = '';
		req.on('data', (c) => (text += c));
		req.on('end', () => {
			const body = text ? JSON.parse(text) : {};
			bodies.push(body);
			handler(req.url ?? '', res, body);
		});
	});
	await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(() => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
});

const model: ModelInfo = { serverId: 'x', name: 'm', chat: true, tools: true, thinking: true, contextLength: 8192 };
const tool = { type: 'function', function: { name: 't', description: '', parameters: { type: 'object', properties: {}, required: [] } } } as const;
const request = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
	model,
	messages: [{ role: 'user', content: 'hi' }],
	numCtx: 16384,
	maxTokens: 500,
	think: false,
	signal: new AbortController().signal,
	...extra,
});

describe('checkLocalUrl', () => {
	it('accepts this computer only', () => {
		expect(checkLocalUrl('http://127.0.0.1:11434/')).toBe('http://127.0.0.1:11434');
		expect(checkLocalUrl(' http://localhost:1234/v1 ')).toBe('http://localhost:1234/v1');
		expect(checkLocalUrl('http://[::1]:80')).toBe('http://[::1]');
		for (const bad of [
			'http://example.com', 'http://127.0.0.1.evil.com', 'http://192.168.1.5:11434', 'https://127.0.0.1',
			'http://127.0.0.1@evil.com', 'http://evil@127.0.0.1', 'file:///c:/x', 'nonsense', '', 'http://0.0.0.0:1',
		]) expect(() => checkLocalUrl(bad), bad).toThrow();
	});
});

describe('checkServerUrl', () => {
	it('allows other computers only over https', () => {
		expect(checkServerUrl('https://api.example.com/v1/')).toBe('https://api.example.com/v1');
		expect(checkServerUrl('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234');
		expect(() => checkServerUrl('http://api.example.com/v1')).toThrow('https://');
	});
});

describe('Ollama', () => {
	it('lets models think that cannot do without it', async () => {
		const url = await serve((path, res, body) => {
			if (path === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'always' }, { name: 'switch' }] }));
			else if (path === '/api/show') {
				const template = body.model === 'always' ? '{{ .Thinking }}<think>' : '{{ if $.Think }}<think>{{ end }}';
				res.end(JSON.stringify({ capabilities: ['completion', 'thinking'], template }));
			} else res.end('{"message":{"content":"Hmm.\\n</think>\\n\\nYes"},"done":true}\n');
		});
		const ollama = new OllamaServer(url);
		const [always, able] = await ollama.listModels();
		expect(await ollama.chat(request({ model: always }))).toMatchObject({ content: 'Yes', thinking: 'Hmm.' });
		expect(bodies[bodies.length - 1]!.think).toBe(true);
		await ollama.chat(request({ model: able }));
		expect(bodies[bodies.length - 1]!.think).toBe(false);
	});

	it('lists local models with their capabilities and hides cloud ones', async () => {
		const url = await serve((path, res, body) => {
			if (path === '/api/tags') {
				res.end(JSON.stringify({ models: ['qwen3:8b', 'gemma:2b', 'embed', 'big:cloud', 'big:120b-cloud', 'broken'].map((name) => ({ name })) }));
			} else if (body.model === 'broken') {
				res.statusCode = 500;
				res.end('{}');
			} else {
				const caps = { 'qwen3:8b': ['completion', 'tools', 'thinking'], 'gemma:2b': ['completion'], embed: ['embedding'] };
				res.end(JSON.stringify({ capabilities: caps[body.model as 'embed'], model_info: { 'a.context_length': 4096 } }));
			}
		});
		const models = await new OllamaServer(url).listModels();
		expect(models.map((m) => [m.name, m.chat, m.tools, m.contextLength])).toEqual([
			['qwen3:8b', true, true, 4096],
			['gemma:2b', true, false, 4096],
			['embed', false, false, 4096],
			['broken', true, false, undefined],
		]);
	});

	it('streams text split at awkward places and caps num_ctx', async () => {
		const url = await serve((_p, res) => {
			const bytes = Buffer.from('{"message":{"content":"né"}}\n{"message":{"content":"w"}}\n{"message":{"tool_calls":[{"function":{"name":"t","arguments":{"a":1}}}]}}\n{"done":true,"done_reason":"stop"}');
			const cut = bytes.indexOf(0xc3) + 1;
			res.write(bytes.subarray(0, cut));
			setTimeout(() => res.end(bytes.subarray(cut)), 20);
		});
		const seen: string[] = [];
		const result = await new OllamaServer(url).chat(request({ onText: (t) => seen.push(t) }));
		expect(seen).toEqual(['né', 'w']);
		expect(result.toolCalls).toEqual([{ name: 't', args: { a: 1 } }]);
		expect(bodies[0]).toMatchObject({ think: false, keep_alive: '10m', options: { num_ctx: 8192, temperature: 0.2 } });
	});

	it('returns tool results with tool_name', async () => {
		const url = await serve((_p, res) => res.end('{"done":true}'));
		await new OllamaServer(url).chat(request({ messages: [{ role: 'tool', content: 'r', toolName: 'search' }] }));
		expect(bodies[0]!.messages).toEqual([{ role: 'tool', content: 'r', tool_name: 'search' }]);
	});

	it('reports a cut-off reply, a mid-stream error and a dropped stream', async () => {
		let reply = '{"done":true,"done_reason":"length"}';
		const url = await serve((_p, res) => res.end(reply));
		const ollama = new OllamaServer(url);
		expect((await ollama.chat(request())).truncated).toBe(true);
		reply = '{"message":{"content":"a"}}\n{"error":"out of memory"}';
		await expect(ollama.chat(request())).rejects.toThrow('out of memory');
		reply = '{"message":{"content":"a"}}';
		await expect(ollama.chat(request())).rejects.toThrow('closed the connection');
	});

	it('stops at once when cancelled', async () => {
		let closed = false;
		const url = await serve((_p, res) => {
			res.on('close', () => (closed = true));
			res.write('{"message":{"content":"a"}}\n');
		});
		const stop = new AbortController();
		const reply = new OllamaServer(url).chat(request({ signal: stop.signal, onText: () => stop.abort() }));
		await expect(reply).rejects.toMatchObject({ name: 'AbortError' });
		await expect.poll(() => closed).toBe(true);
	});

	it('explains when it is off or a model has no tools', async () => {
		await expect(new OllamaServer('http://127.0.0.1:1').chat(request())).rejects.toThrow(ServerOfflineError);
		const url = await serve((_p, res) => {
			res.statusCode = 400;
			res.end('{"error":"m does not support tools"}');
		});
		await expect(new OllamaServer(url).chat(request({ tools: [tool as never] }))).rejects.toThrow(ToolsUnsupportedError);
	});
});

describe('OpenAI-compatible servers', () => {
	it('joins tool calls that arrive in pieces', async () => {
		const events = [
			{ delta: { content: 'ok' } },
			{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"pa' } }] } },
			{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'bad', arguments: '{oops' } }] } },
			{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } },
			{ delta: {}, finish_reason: 'tool_calls' },
		];
		const url = await serve((_p, res) => res.end(': ping\n\n' + events.map((e) => `data: ${JSON.stringify({ choices: [e] })}\n\n`).join('') + 'data: [DONE]\n\n'));
		const result = await new OpenAiServer('lm', 'LM Studio', `${url}/v1`).chat(request());
		expect(result.content).toBe('ok');
		expect(result.toolCalls).toEqual([
			{ id: 'c1', name: 'read', args: { path: 'a' } },
			{ id: 'c2', name: 'bad', args: null },
		]);
		expect(JSON.stringify(bodies[0])).not.toContain('num_ctx');
	});

	it('links results to calls and spots a tools refusal', async () => {
		const url = await serve((_p, res, body) => {
			if (body.tools) {
				res.statusCode = 500;
				res.end('{"error":{"message":"tools param requires --jinja flag"}}');
			} else res.end('data: [DONE]\n');
		});
		const lm = new OpenAiServer('lm', 'LM Studio', url);
		await expect(lm.chat(request({ tools: [tool as never] }))).rejects.toThrow(ToolsUnsupportedError);
		await lm.chat(request({
			messages: [
				{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', args: { path: 'a' } }] },
				{ role: 'tool', content: 'r', toolName: 'read', toolCallId: 'c1' },
			],
		}));
		expect(bodies[1]!.messages).toEqual([
			{ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] },
			{ role: 'tool', content: 'r', tool_call_id: 'c1' },
		]);
	});
});

describe('Anthropic', () => {
	const sse = (events: object[]) => events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join('');
	const reply = [
		{ type: 'message_start', message: {} },
		{ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
		{ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
		{ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'read', input: {} } },
		{ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
		{ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"a"}' } },
		{ type: 'content_block_stop', index: 1 },
		{ type: 'message_delta', delta: { stop_reason: 'tool_use' } },
		{ type: 'message_stop' },
	];

	it('keeps signed thinking and returns results in one user message', async () => {
		const url = await serve((_p, res) => res.end(sse(reply)));
		const server = new AnthropicServer('key', url);
		const first = await server.chat(request({ model: { ...model, serverId: 'anthropic' }, tools: [tool as never] }));
		expect(first.toolCalls).toEqual([{ id: 'tu1', name: 'read', args: { path: 'a' } }]);
		await server.chat(request({
			messages: [
				{ role: 'system', content: 'sys' },
				{ role: 'user', content: 'hi' },
				{ role: 'assistant', content: '', toolCalls: first.toolCalls, raw: first.raw },
				{ role: 'tool', content: 'r', toolCallId: 'tu1' },
				{ role: 'assistant', content: '' },
				{ role: 'user', content: 'next' },
			],
		}));
		const body = bodies[1]!;
		expect(body.system).toBe('sys');
		expect(body).not.toHaveProperty('temperature');
		expect(body.messages).toEqual([
			{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
			{ role: 'assistant', content: [
				{ type: 'thinking', thinking: 'hm', signature: 'sig' },
				{ type: 'tool_use', id: 'tu1', name: 'read', input: { path: 'a' } },
			] },
			{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'r' }, { type: 'text', text: 'next' }] },
		]);
	});

	it('reports the length limit and errors', async () => {
		let events: object[] = [{ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }];
		const url = await serve((_p, res) => res.end(sse(events)));
		const server = new AnthropicServer('key', url);
		expect((await server.chat(request())).truncated).toBe(true);
		events = [{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }];
		await expect(server.chat(request())).rejects.toThrow('Overloaded');
	});
});

it('sends pictures the way each server wants them', async () => {
	const messages = [{ role: 'user' as const, content: 'what is this?', images: ['QUJD'] }];
	const url = await serve((_path, res) => res.end('{"error":"stop"}\n'));
	for (const s of [new OllamaServer(url), new OpenAiServer('openai', 'OpenAI', url), new AnthropicServer('k', url)]) {
		await s.chat(request({ messages })).catch(() => undefined);
	}
	const sent = bodies.map((b) => (b.messages as object[])[0]);
	expect(sent[0]).toMatchObject({ content: 'what is this?', images: ['QUJD'] });
	expect(sent[1]).toMatchObject({ content: [{ type: 'text' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }] });
	expect(sent[2]).toMatchObject({ content: [{ type: 'image', source: { media_type: 'image/jpeg', data: 'QUJD' } }, { type: 'text' }] });
});
