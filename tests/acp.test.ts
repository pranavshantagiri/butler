import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AcpAgent, AgentToolCall } from '../src/acp';
import { openCodeEnv } from '../src/providers';
import { compareSnapshots, takeSnapshot } from '../src/snapshot';
import { ChangeLog } from '../src/undo';
import { DiskVault } from './disk-vault';

const COMMAND = `node "${path.join(__dirname, 'fake-agent.cjs')}"`;
let root: string;
let agent: AcpAgent;
let text: string;
let asked: AgentToolCall[];
let choice: string | null;

function make(env: Record<string, string> = {}, command = COMMAND) {
	agent = new AcpAgent('Fake', command, root, env, {
		onText: (t) => (text += t), onThinking: () => undefined, onToolCall: () => undefined, onOptions: () => undefined,
		onPermission: async (call) => (asked.push(structuredClone(call)), choice),
	});
	return agent;
}
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
	fs.writeFileSync(path.join(root, 'n.md'), 'x');
	text = '';
	asked = [];
	choice = 'yes';
});
afterEach(async () => {
	agent.dispose();
	// Windows keeps the folder locked until the agent's processes are really gone.
	await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

it('starts, switches model, asks for permission, and its changes can be undone', async () => {
	await make().start('1');
	expect(agent.options[0]).toMatchObject({ category: 'model', value: 'a', choices: [{ value: 'a' }, { value: 'b' }] });
	await agent.setOption('model', 'b');
	expect(agent.options[0]!.value).toBe('b');
	const before = await takeSnapshot(root, '.obsidian');
	expect(await agent.prompt('go', new AbortController().signal)).toBe('end_turn');
	expect(asked).toMatchObject([{ title: 'Edit n.md', kind: 'edit', paths: ['n.md'], diffs: [{ path: 'n.md', before: 'x', after: 'y' }] }]);
	const { changes } = compareSnapshots(before, await takeSnapshot(root, '.obsidian', before));
	expect(changes).toEqual([{ kind: 'edit', path: 'n.md', before: 'x', after: 'y' }]);
	const log = new ChangeLog({ read: async () => null, write: async () => undefined });
	await log.recordDone(changes);
	await log.undoLast(new DiskVault(root));
	expect(fs.readFileSync(path.join(root, 'n.md'), 'utf8')).toBe('x');
});

it('reports a rejection and a stopped request to the agent', async () => {
	choice = null;
	await make().start('1');
	await agent.prompt('go', new AbortController().signal);
	expect(text).toBe('done {"outcome":"cancelled"}');
	const stop = new AbortController();
	const turn = agent.prompt('hang', stop.signal);
	await expect.poll(() => text).toContain('wait');
	stop.abort();
	expect(await turn).toBe('cancelled');
	expect(agent.running).toBe(true);
});

it('explains a crash, a missing program and a missing login', async () => {
	await make().start('1');
	await expect(agent.prompt('crash', new AbortController().signal)).rejects.toThrow('kaboom');
	expect(agent.running).toBe(false);
	await expect(make({}, 'butler-no-such-program').start('1')).rejects.toThrow('stopped running');
	await expect(make({ NO_LOGIN: '1' }).start('1')).rejects.toThrow('sign in');
});

it('compares folders, new files, deletions and binaries', async () => {
	fs.writeFileSync(path.join(root, 'pic.png'), 'a');
	fs.mkdirSync(path.join(root, '.obsidian'));
	const before = await takeSnapshot(root, '.obsidian');
	fs.mkdirSync(path.join(root, 'D/E'), { recursive: true });
	fs.writeFileSync(path.join(root, 'D/E/new.md'), 'new');
	fs.writeFileSync(path.join(root, '.obsidian/app.json'), '{}');
	fs.rmSync(path.join(root, 'n.md'));
	fs.rmSync(path.join(root, 'pic.png'));
	expect(compareSnapshots(before, await takeSnapshot(root, '.obsidian', before))).toEqual({
		changes: [
			{ kind: 'folder', path: 'D' }, { kind: 'folder', path: 'D/E' },
			{ kind: 'create', path: 'D/E/new.md', content: 'new' }, { kind: 'delete', path: 'n.md', before: 'x' },
		],
		notUndoable: ['pic.png'],
	});
	make();
});

it('makes opencode ask, and keeps other settings', () => {
	const config = JSON.parse(openCodeEnv('{"model":"m","permission":{"edit":"allow","webfetch":"deny"}}').OPENCODE_CONFIG_CONTENT!);
	expect(config).toEqual({ model: 'm', permission: { edit: 'ask', bash: 'ask', external_directory: 'ask', webfetch: 'deny' } });
	make();
});
