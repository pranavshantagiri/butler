import { describe, expect, it } from 'vitest';
import { AgentOptions, forgetOldFiles, onlyPromises, runAgent, trimHistory, writtenCall } from '../src/agent';
import { ChatMessage, ChatResult, ToolCall } from '../src/types';

const reply = (extra: Partial<ChatResult> = {}): ChatResult => ({ content: '', thinking: '', toolCalls: [], truncated: false, ...extra });
const call = (name: string, args: ToolCall['args'] = {}): ToolCall => ({ name, args });

function setup(replies: (ChatResult | (() => ChatResult))[], extra: Partial<AgentOptions> = {}) {
	const history: ChatMessage[] = [{ role: 'user', content: 'go' }];
	const ran: string[] = [];
	let i = 0;
	const options: AgentOptions = {
		systemPrompt: 'sys', history, tools: [], context: 4096, signal: new AbortController().signal,
		chat: async () => {
			const next = replies[Math.min(i++, replies.length - 1)]!;
			return typeof next === 'function' ? next() : next;
		},
		execute: async (c) => {
			ran.push(c.name);
			return { ok: true, text: 'result' };
		},
		...extra,
	};
	return { options, history, ran };
}

describe('runAgent', () => {
	it('runs tools in order and returns results to the model', async () => {
		const { options, history, ran } = setup([reply({ thinking: 't', toolCalls: [call('a'), call('b')] }), reply({ content: 'done' })]);
		expect(await runAgent(options)).toBe('done');
		expect(ran).toEqual(['a', 'b']);
		expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
		expect(history[1]!.thinking).toBe('t');
		expect(history[2]).toMatchObject({ toolName: 'a', toolCallId: history[1]!.toolCalls![0]!.id });
		expect(history[2]!.toolCallId).toMatch(/^[a-z0-9]{9}$/);
	});

	it('does not run calls from a cut-off reply', async () => {
		const { options, history, ran } = setup([reply({ truncated: true, toolCalls: [call('a')] })]);
		expect(await runAgent(options)).toBe('too-long');
		expect(ran).toEqual([]);
		expect(history[1]!.toolCalls).toBeUndefined();
	});

	it('stops when the same call fails twice, whatever the argument order', async () => {
		const { options, history } = setup(
			[reply({ toolCalls: [call('a', { x: 1, y: 2 })] }), reply({ toolCalls: [call('a', { y: 2, x: 1 }), call('b')] })],
			{ execute: async () => ({ ok: false, text: 'no' }) },
		);
		expect(await runAgent(options)).toBe('repeated-failure');
		expect(history.filter((m) => m.role === 'tool')).toHaveLength(3);
	});

	it('ends when the user rejects a change, without asking the model again', async () => {
		const { options, history } = setup([reply({ toolCalls: [call('a'), call('b')] })], { execute: async () => ({ ok: false, text: 'no', rejected: true }) });
		expect(await runAgent(options)).toBe('rejected');
		expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant']);
		expect(history[3]!.content).toContain('Not run');
	});

	it('stops after 15 rounds', async () => {
		const { options, ran } = setup([reply({ toolCalls: [call('a')] })]);
		expect(await runAgent(options)).toBe('too-many-rounds');
		expect(ran).toHaveLength(15);
	});

	it('stops between tools and answers every call', async () => {
		const stop = new AbortController();
		const { options, history } = setup([reply({ toolCalls: [call('a'), call('b')] })], {
			signal: stop.signal,
			execute: async () => {
				stop.abort();
				return { ok: true, text: 'r' };
			},
		});
		expect(await runAgent(options)).toBe('stopped');
		expect(history.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['r', expect.stringContaining('Not run')]);
	});

	it('keeps the partial reply when stopped or broken', async () => {
		const stop = new AbortController();
		const { options, history } = setup([], {
			signal: stop.signal,
			chat: async (_m, _t, onText) => {
				onText('half');
				stop.abort();
				throw new Error('x');
			},
		});
		expect(await runAgent(options)).toBe('stopped');
		expect(history[1]).toEqual({ role: 'assistant', content: 'half' });
	});
});

describe('a reply that only promises', () => {
	const promise = "I'll make the note structure with sections for each tag using headings. Let me process that.";
	const tools = [{ type: 'function', function: { name: 'a', description: '', parameters: { type: 'object', properties: {}, required: [] } } }] as AgentOptions['tools'];

	it('is asked once more, without leaving a trace in the history', async () => {
		const sent: ChatMessage[][] = [];
		const { options, history, ran } = setup([], { tools });
		const replies = [reply({ content: promise }), reply({ toolCalls: [call('a')] }), reply({ content: 'Done.' })];
		options.chat = async (messages) => (sent.push(messages), replies[sent.length - 1]!);
		expect(await runAgent(options)).toBe('done');
		expect(ran).toEqual(['a']);
		expect(sent[1]![1]!.content).toContain('make it now by calling a tool');
		expect(history.map((m) => m.content)).toEqual(['go', '', 'result', 'Done.']);
	});

	it('is reported when asking again does not help', async () => {
		const { options, history } = setup([reply({ content: promise })], { tools });
		expect(await runAgent(options)).toBe('only-promised');
		expect(history).toHaveLength(2);
		const other = setup([reply({ content: promise }), reply({ content: 'It is easy. You can do it.' })], { tools });
		expect(await runAgent(other.options)).toBe('only-promised');
	});

	it('is left alone without tools, or once a change was answered', async () => {
		expect(await runAgent(setup([reply({ content: promise })]).options)).toBe('done');
		expect(await runAgent(setup([reply({ content: promise })], { tools, settled: () => true }).options)).toBe('done');
	});

	it('is not confused with a call written as text, which runs', async () => {
		const { options, history, ran } = setup([reply({ content: '<tool>\n{"name": "a", "arguments": {"q": "x"}}\n</tool>' }), reply({ content: 'Found.' })], { tools });
		expect(await runAgent(options)).toBe('done');
		expect(ran).toEqual(['a']);
		expect(history[1]).toMatchObject({ content: '', toolCalls: [{ name: 'a', args: { q: 'x' } }] });
		expect(writtenCall('```json\n{"name":"a","arguments":{}}\n```', tools)).toEqual({ name: 'a', args: {} });
		for (const text of ['{"name":"other","arguments":{}}', 'Use {"name":"a","arguments":{}}', '{"name":"a"}', '{broken}', 'Hi']) expect(writtenCall(text, tools), text).toBeNull();
	});

	it('is told apart from answers, offers and questions', () => {
		for (const text of [promise, "The file is empty. Let's proceed to organize the content into a proper table.", "I'm unable to edit or modify notes directly. Please share the text.", 'I\u2019ll create the sections for you.', 'Very good, sir. I shall read the note first.', 'Let me look:', 'None of the provided functions can be used to add bread. Let me know if you need help!',
			"I cannot determine which books are on this list without access to the note's content. Please provide the note's text.",
			"I don't have access to the file."]) {
			expect(onlyPromises(text), text).toBe(true);
		}
		for (const text of [
			'', 'The budget is 4200.', 'No tools are needed. It is Paris.', 'You cannot read this book without a dictionary.', 'None of the books are listed.', "I'll group them by tag. Shall I go ahead?", 'Let me know if you want more.', "I'll be happy to help.",
			"I'll do it once you add the note.", 'I will not change it.', "If you add the note, I'll sort it once you are ready.",
		]) expect(onlyPromises(text), text).toBe(false);
	});
});

it('sends files from earlier requests only in short', () => {
	const long = 'x'.repeat(5000);
	const turn: ChatMessage[] = [
		{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls: [call('write', { path: 'a.md', content: long })], raw: { serverId: 's', content: [] } },
		{ role: 'tool', content: long, toolName: 'write' },
	];
	const [, written, read, , current, now] = forgetOldFiles([...turn, ...turn]);
	expect(written!.toolCalls![0]!.args).toMatchObject({ path: 'a.md' });
	expect(JSON.stringify(written).length).toBeLessThan(500);
	expect(written!.raw).toBeUndefined();
	expect(read!.content.length).toBeLessThan(700);
	expect([current, now]).toEqual(turn.slice(1));
	expect(turn[2]!.content).toBe(long);
});

describe('trimHistory', () => {
	const big = 'x'.repeat(4000);
	const turn = (n: number): ChatMessage[] => [
		{ role: 'user', content: `q${n}` },
		{ role: 'assistant', content: '', toolCalls: [call('read')] },
		{ role: 'tool', content: big, toolName: 'read' },
		{ role: 'assistant', content: `a${n}` },
	];
	const system: ChatMessage = { role: 'system', content: 'sys' };

	it('leaves short history alone and never changes the original', () => {
		const messages = [system, ...turn(1), ...turn(2)];
		expect(trimHistory(messages, 10000)).toEqual(messages);
		trimHistory(messages, 500);
		expect(messages[3]!.content).toBe(big);
	});

	it('shortens the oldest result first', () => {
		const out = trimHistory([system, ...turn(1), ...turn(2)], 1500);
		expect(out).toHaveLength(9);
		expect(out[3]!.content.length).toBeLessThan(300);
		expect(out[7]!.content).toBe(big);
	});

	it('keeps the system prompt and latest request, and never splits a call from its result', () => {
		const messages = [system, ...Array.from({ length: 40 }, (_, i) => turn(i)).flat(), { role: 'user', content: 'latest' } as const];
		for (const limit of [50, 200, 1000, 3000]) {
			const out = trimHistory(messages, limit);
			expect(out[0]!.content).toBe('sys');
			expect(out[out.length - 1]!.content).toBe('latest');
			out.forEach((m, i) => m.role === 'tool' && expect(out[i - 1]!.toolCalls).toBeDefined());
		}
	});

	it('fits a long tool run inside one turn', () => {
		const rounds = Array.from({ length: 12 }, () => turn(0).slice(1, 3)).flat();
		const out = trimHistory([system, { role: 'user', content: 'latest' }, ...rounds], 700);
		expect(out[1]!.content).toBe('latest');
		expect(out.reduce((n, m) => n + m.content.length / 4, 0)).toBeLessThan(700);
	});
});

it('sends only the latest pictures again', () => {
	const sent = forgetOldFiles([
		{ role: 'user', content: 'a', images: ['1'] },
		{ role: 'assistant', content: 'b' },
		{ role: 'user', content: 'c', images: ['2'] },
		{ role: 'assistant', content: 'd' },
		{ role: 'user', content: 'e' },
	]);
	expect(sent.map((m) => m.images)).toEqual([undefined, undefined, ['2'], undefined, undefined]);
});
