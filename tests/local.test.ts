import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentContext, findOllama, installedModels, ollamaFolders, startOllama } from '../src/local';
import { fittingContext, withLocalModels } from '../src/providers';
import { ModelInfo } from '../src/types';

let root: string;
beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-'))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function install(name: string, { family = 'qwen3', parser = '', template = '', weights = true } = {}) {
	fs.mkdirSync(path.join(root, 'blobs'), { recursive: true });
	const blob = (kind: string, text: string, size = text.length) => {
		const id = `${name}-${kind}`.replace(/\W/g, '');
		fs.writeFileSync(path.join(root, 'blobs', `sha256-${id}`), text);
		return { mediaType: `application/vnd.ollama.image.${kind}`, digest: `sha256:${id}`, size };
	};
	const file = path.join(root, 'manifests', ...name.split('/'));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const layers = [...(weights ? [blob('model', '', 1000)] : []), ...(template ? [blob('template', template)] : [])];
	fs.writeFileSync(file, JSON.stringify({ config: blob('config', JSON.stringify({ model_family: family, parser })), layers }));
}

it('lists installed models while Ollama is off', async () => {
	install('registry.ollama.ai/library/qwen3/1.7b', { template: '{{ .Tools }}' });
	install('registry.ollama.ai/huihui_ai/qwen3.8-abliterated/latest', { family: 'qwen35', parser: 'qwen3.5', template: '{{ .Prompt }}' });
	install('registry.ollama.ai/library/nomic-embed-text/latest', { family: 'nomic-bert' });
	install('registry.ollama.ai/library/big/cloud', { weights: false });
	install('hf.co/someone/model/Q4', {});
	fs.writeFileSync(path.join(root, 'manifests', 'registry.ollama.ai', 'library', 'qwen3', 'broken'), '{');
	const models = await installedModels([path.join(root, 'none'), root]);
	expect(models.map((m) => [m.name, m.chat, m.tools]).sort()).toEqual([
		['hf.co/someone/model:Q4', true, false],
		['huihui_ai/qwen3.8-abliterated:latest', true, true],
		['nomic-embed-text:latest', false, false],
		['qwen3:1.7b', true, true],
	]);
	expect(models.every((m) => m.asleep && m.size! >= 1000)).toBe(true);
});

it('knows where Ollama lives on each system', () => {
	expect(ollamaFolders({ OLLAMA_MODELS: '/big/disk' }, '/home/a', 'linux')).toEqual(['/big/disk']);
	expect(ollamaFolders({}, '/home/a', 'linux')).toHaveLength(3);
	expect(ollamaFolders({}, '/Users/a', 'darwin')).toEqual([path.join('/Users/a', '.ollama', 'models')]);
	fs.writeFileSync(path.join(root, 'ollama'), '');
	expect(findOllama(root, 'linux', {})).toBe(path.join(root, 'ollama'));
	expect(findOllama(path.join(root, 'none'), 'linux', {})).toBeNull();
});

it('explains when Ollama cannot be started', async () => {
	const { signal } = new AbortController();
	const never = async () => false;
	await expect(startOllama('http://127.0.0.1:1', async () => true, signal, null)).resolves.toBeUndefined();
	await expect(startOllama('http://127.0.0.1:1', never, signal, null)).rejects.toThrow('not installed');
	await expect(startOllama('http://127.0.0.1:1', never, signal, path.join(root, 'gone'))).rejects.toThrow('could not start');
});

it('gives agents more context only where there is memory for it', () => {
	expect(agentContext(16e9)).toEqual({ OLLAMA_CONTEXT_LENGTH: '16384' });
	expect(agentContext(8e9)).toEqual({});
});

it('chooses a context that fits the memory', () => {
	const gb = 1e9;
	const model = (size: number, tokenBytes: number): ModelInfo => ({ serverId: 'ollama', name: 'm', chat: true, tools: true, thinking: false, size: size * gb, tokenBytes });
	expect(fittingContext(model(1.4, 114_688), 16.5 * gb)).toBe(16_384);
	expect(fittingContext(model(2.5, 147_456), 16.5 * gb)).toBe(8192);
	expect(fittingContext(model(5, 147_456), 64 * gb)).toBe(32_768);
	expect(fittingContext(model(17, 150_000), 16.5 * gb)).toBe(4096);
});

it('offers local models in opencode without touching its other settings', () => {
	const base: ModelInfo = { serverId: 'ollama', name: 'a:1b', chat: true, tools: true, thinking: false, size: 1 };
	const env = { OPENCODE_CONFIG_CONTENT: '{"permission":{"edit":"ask"},"provider":{"mine":{}}}' };
	const config = JSON.parse(withLocalModels(env, 'http://127.0.0.1:11434', [base, { ...base, name: 'b', tools: false }]).OPENCODE_CONFIG_CONTENT!);
	expect(config.permission).toEqual({ edit: 'ask' });
	expect(Object.keys(config.provider)).toEqual(['ollama', 'mine']);
	expect(Object.keys(config.provider.ollama.models)).toEqual(['a:1b']);
	expect(withLocalModels(env, 'http://127.0.0.1:11434', [])).toBe(env);
});
