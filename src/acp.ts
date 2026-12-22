import { ChildProcess, spawn } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { clearTimeout, setTimeout } from 'timers';
import { abortError } from './http';

/**
 * A small client for the Agent Client Protocol (version 1), which opencode, pi,
 * Claude Code, Codex, Gemini and others speak over standard input and output.
 * No Obsidian imports.
 */

const START_TIMEOUT_MS = 60000;
const CANCEL_GRACE_MS = 5000;
const MAX_STDERR_CHARS = 2000;

export interface AgentToolCall {
	id: string;
	title: string;
	kind: string;
	status: string;
	paths: string[];
	diffs: { path: string; before: string; after: string }[];
	command?: string;
}

export interface PermissionOption {
	optionId: string;
	name: string;
	kind: string;
}

export interface AgentOption {
	id: string;
	name: string;
	category: string;
	value: string;
	choices: { value: string; name: string }[];
}

export interface AgentHandlers {
	onText(chunk: string): void;
	onThinking(chunk: string): void;
	onToolCall(call: AgentToolCall): void;
	onOptions(options: AgentOption[]): void;
	/** Returns the chosen option, or null if the request was stopped. */
	onPermission(call: AgentToolCall, options: PermissionOption[]): Promise<string | null>;
}

interface Message {
	id?: number | string | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code?: number; message?: string; data?: unknown };
}

export class AcpAgent {
	private process: ChildProcess | null = null;
	private nextId = 1;
	private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	private readonly calls = new Map<string, AgentToolCall>();
	private sessionId = '';
	private stderr = '';
	private failure: Error | null = null;
	private prompting = false;
	options: AgentOption[] = [];

	constructor(
		private readonly name: string,
		private readonly command: string,
		private readonly cwd: string,
		private readonly env: Record<string, string>,
		private readonly handlers: AgentHandlers,
	) {}

	get running(): boolean {
		return this.process !== null && this.failure === null;
	}

	async start(clientVersion: string): Promise<void> {
		// The command comes from the settings and may be a script such as an npm
		// shim, which Windows can only start through a shell.
		const child = spawn(this.command, {
			cwd: this.cwd,
			env: { ...process.env, PATH: fullPath(), ...this.env },
			shell: true,
			windowsHide: true,
			detached: process.platform !== 'win32',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		this.process = child;
		child.on('error', (error) => this.fail(error));
		child.on('close', () => this.fail(new Error(this.exitMessage())));
		child.stdin.on('error', () => undefined);
		child.stderr.on('data', (data: Buffer) => {
			this.stderr = (this.stderr + data.toString()).slice(-MAX_STDERR_CHARS);
		});
		const decoder = new StringDecoder('utf8');
		let pending = '';
		child.stdout.on('data', (data: Buffer) => {
			pending += decoder.write(data);
			const lines = pending.split('\n');
			pending = lines.pop() ?? '';
			for (const line of lines) this.receive(line);
		});

		const timeout = setTimeout(() => {
			this.fail(new Error(`${this.name} did not start within a minute.`));
			this.dispose();
		}, START_TIMEOUT_MS);
		try {
			const hello = (await this.request('initialize', {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: { name: 'butler', title: 'Butler', version: clientVersion },
			})) as { protocolVersion?: number };
			if (hello.protocolVersion !== 1) throw new Error(`${this.name} uses a protocol version that Butler does not know.`);
			const session = (await this.request('session/new', { cwd: this.cwd, mcpServers: [] })) as {
				sessionId: string;
				configOptions?: unknown;
			};
			this.sessionId = session.sessionId;
			this.setOptions(session.configOptions);
		} catch (error) {
			this.dispose();
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}

	async setOption(id: string, value: string): Promise<void> {
		const reply = (await this.request('session/set_config_option', {
			sessionId: this.sessionId,
			configId: id,
			value,
		})) as { configOptions?: unknown };
		this.setOptions(reply.configOptions);
	}

	/** Sends a message and resolves when the agent has finished its turn. */
	async prompt(text: string, signal: AbortSignal): Promise<string> {
		if (signal.aborted) throw abortError();
		this.calls.clear();
		this.prompting = true;
		let force: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
			// An agent that ignores the request must not keep changing files.
			force = setTimeout(() => {
				this.fail(abortError());
				this.dispose();
			}, CANCEL_GRACE_MS);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		try {
			const reply = (await this.request('session/prompt', {
				sessionId: this.sessionId,
				prompt: [{ type: 'text', text }],
			})) as { stopReason?: string };
			return reply.stopReason ?? 'end_turn';
		} finally {
			this.prompting = false;
			signal.removeEventListener('abort', onAbort);
			if (force) clearTimeout(force);
		}
	}

	/** Ends the agent and every process it started. */
	dispose(): void {
		const child = this.process;
		this.process = null;
		this.fail(new Error(`${this.name} was closed.`));
		if (!child?.pid || child.exitCode !== null) return;
		if (process.platform === 'win32') {
			spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
		} else {
			try {
				process.kill(-child.pid, 'SIGTERM');
			} catch {
				child.kill();
			}
		}
	}

	private exitMessage(): string {
		const detail = this.stderr.trim().split('\n').slice(-4).join('\n');
		return `${this.name} stopped running.${detail ? `\n${detail}` : ''}`;
	}

	private fail(error: Error): void {
		if (!this.failure) this.failure = error;
		for (const { reject } of this.waiting.values()) reject(this.failure);
		this.waiting.clear();
	}

	private send(message: object): void {
		this.process?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
	}

	private request(method: string, params: object): Promise<unknown> {
		if (this.failure) return Promise.reject(this.failure);
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.send({ id, method, params });
		});
	}

	private receive(line: string): void {
		let message: Message;
		try {
			message = JSON.parse(line) as Message;
		} catch {
			return; // Some agents print a banner first.
		}
		if (!message || typeof message !== 'object') return;
		if (message.method) {
			void this.handle(message);
			return;
		}
		const waiting = this.waiting.get(Number(message.id));
		if (!waiting) return;
		this.waiting.delete(Number(message.id));
		if (message.error) waiting.reject(new Error(this.describeError(message.error)));
		else waiting.resolve(message.result ?? {});
	}

	private describeError(error: NonNullable<Message['error']>): string {
		if (error.code === -32000) return `${this.name} needs you to sign in. Open a terminal, run it there once and log in.`;
		const data = error.data as { message?: unknown; details?: unknown } | string | undefined;
		const detail = typeof data === 'string' ? data : (data?.message ?? data?.details);
		return `${this.name}: ${error.message ?? 'unknown error'}${typeof detail === 'string' ? ` (${detail})` : ''}`;
	}

	private async handle(message: Message): Promise<void> {
		const params = message.params ?? {};
		if (message.method === 'session/update') {
			if (params.sessionId === this.sessionId) this.update(params.update as Record<string, unknown>);
			return;
		}
		if (message.id === undefined || message.id === null) return;
		if (message.method !== 'session/request_permission') {
			this.send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
			return;
		}
		let choice: string | null = null;
		if (this.prompting) {
			const call = this.mergeCall(params.toolCall as Record<string, unknown>);
			choice = await this.handlers.onPermission(call, (params.options as PermissionOption[]) ?? []).catch(() => null);
		}
		this.send({
			id: message.id,
			result: { outcome: choice === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: choice } },
		});
	}

	private update(update: Record<string, unknown>): void {
		const text = (update.content as { text?: string } | undefined)?.text;
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				if (text && this.prompting) this.handlers.onText(text);
				break;
			case 'agent_thought_chunk':
				if (text && this.prompting) this.handlers.onThinking(text);
				break;
			case 'tool_call':
			case 'tool_call_update':
				this.handlers.onToolCall(this.mergeCall(update));
				break;
			case 'config_option_update':
				this.setOptions(update.configOptions);
				break;
		}
	}

	/** Updates carry only what changed, so they are added to what is known. */
	private mergeCall(update: Record<string, unknown>): AgentToolCall {
		const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
		const call = this.calls.get(id) ?? { id, title: '', kind: 'other', status: 'pending', paths: [], diffs: [] };
		if (typeof update.title === 'string' && update.title) call.title = update.title;
		if (typeof update.kind === 'string') call.kind = update.kind;
		if (typeof update.status === 'string') call.status = update.status;
		if (Array.isArray(update.locations)) {
			const paths = (update.locations as { path?: unknown }[]).map((l) => l.path).filter((p): p is string => typeof p === 'string');
			if (paths.length) call.paths = [...new Set(paths)];
		}
		if (Array.isArray(update.content)) {
			const diffs = (update.content as Record<string, unknown>[]).filter((c) => c.type === 'diff');
			if (diffs.length) {
				call.diffs = diffs.map((d) => ({
					path: String(d.path),
					before: typeof d.oldText === 'string' ? d.oldText : '',
					after: typeof d.newText === 'string' ? d.newText : '',
				}));
			}
		}
		const command = (update.rawInput as { command?: unknown } | null | undefined)?.command;
		if (typeof command === 'string') call.command = command;
		else if (Array.isArray(command)) call.command = command.join(' ');
		this.calls.set(id, call);
		return call;
	}

	private setOptions(value: unknown): void {
		if (!Array.isArray(value)) return;
		type Choice = { value: string; name: string };
		type Group = { options: Choice[] };
		this.options = (value as Record<string, unknown>[])
			.filter((o) => o.type === 'select' && Array.isArray(o.options))
			.map((o) => ({
				id: String(o.id),
				name: String(o.name),
				category: typeof o.category === 'string' ? o.category : '',
				value: String(o.currentValue),
				choices: (o.options as (Choice | Group)[]).flatMap((c) => ('options' in c ? c.options : [c])),
			}));
		this.handlers.onOptions(this.options);
	}
}

/** Apps started from the macOS Dock or a Linux menu do not see the shell's PATH. */
function fullPath(): string {
	const current = process.env.PATH ?? process.env.Path ?? '';
	if (process.platform === 'win32') return current;
	const home = os.homedir();
	const extra = [
		'/opt/homebrew/bin', '/usr/local/bin', `${home}/.local/bin`, `${home}/.npm-global/bin`,
		`${home}/.bun/bin`, `${home}/.opencode/bin`, `${home}/.volta/bin`,
	];
	return [...new Set([...current.split(path.delimiter), ...extra])].filter(Boolean).join(path.delimiter);
}
