import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, it } from 'vitest';
import { agentStates, commonFolders, listPrograms } from '../src/detect';
import { AGENT_PRESETS } from '../src/providers';

it('finds programs in the search path and ignores folders that do not exist', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
	try {
		for (const name of ['opencode.cmd', 'claude.EXE', 'notes.txt', 'codex']) fs.writeFileSync(path.join(root, name), '');
		const search = [root, path.join(root, 'none'), 'relative', ''].join(path.delimiter);
		expect([...(await listPrograms(search, true))].sort()).toEqual(['claude', 'opencode']);
		expect([...(await listPrograms(search, false))]).toContain('codex');
	} finally {
		fs.rmSync(root, { recursive: true });
	}
});

it('looks in Node version managers, newest version first', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'));
	try {
		const versions = path.join(home, '.nvm', 'versions', 'node');
		for (const version of ['v9.1.0', 'v22.3.0', 'v20.12.2']) fs.mkdirSync(path.join(versions, version), { recursive: true });
		expect(commonFolders(home, false, {}).filter((folder) => folder.startsWith(versions))).toEqual(
			['v22.3.0', 'v20.12.2', 'v9.1.0'].map((version) => path.join(versions, version, 'bin')),
		);
		expect(commonFolders(home, true, {})).toContain(path.join(home, 'AppData', 'Roaming', 'npm'));
	} finally {
		fs.rmSync(home, { recursive: true });
	}
});

it('tells ready agents from those that lack a connector', () => {
	const states = agentStates(new Set(['opencode', 'claude', 'pi', 'pi-acp']));
	expect(states).toMatchObject({ opencode: 'ready', 'claude-code': 'needs-connector', pi: 'ready', codex: 'missing', goose: 'missing' });
	expect(Object.keys(states)).toHaveLength(AGENT_PRESETS.length);
});
