import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fullPath } from './detect';
import { ModelInfo } from './types';

/** Finds the models Ollama has installed while it is off, and starts it. No Obsidian imports. */

const START_TIMEOUT_MS = 30_000;
const POLL_MS = 250;
const MAX_TEMPLATE_BYTES = 200_000;
const DEFAULT_HOST = 'registry.ollama.ai';

interface Layer {
	mediaType: string;
	digest: string;
	size: number;
}

/** Where Ollama keeps its models: the user's own folder, or that of the Linux service. */
export function ollamaFolders(env = process.env, home = os.homedir(), platform: string = process.platform): string[] {
	if (env.OLLAMA_MODELS) return [env.OLLAMA_MODELS];
	const own = path.join(home, '.ollama', 'models');
	return platform === 'linux' ? [own, '/usr/share/ollama/.ollama/models', '/var/lib/ollama/models'] : [own];
}

async function names(folder: string): Promise<string[]> {
	return (await fs.promises.readdir(folder).catch((): string[] => [])).filter((name) => !name.startsWith('.'));
}

/** Reads the list of installed models from Ollama's own files. */
export async function installedModels(folders = ollamaFolders()): Promise<ModelInfo[]> {
	const found = new Map<string, ModelInfo>();
	for (const folder of folders) {
		const root = path.join(folder, 'manifests');
		for (const host of await names(root)) {
			for (const owner of await names(path.join(root, host))) {
				for (const model of await names(path.join(root, host, owner))) {
					for (const tag of await names(path.join(root, host, owner, model))) {
						const start = host !== DEFAULT_HOST ? `${host}/${owner}/` : owner !== 'library' ? `${owner}/` : '';
						const name = `${start}${model}:${tag}`;
						const info = await describe(folder, path.join(root, host, owner, model, tag), name).catch(() => null);
						if (info && !found.has(name)) found.set(name, info);
					}
				}
			}
		}
	}
	return [...found.values()];
}

async function describe(folder: string, manifestFile: string, name: string): Promise<ModelInfo | null> {
	const manifest = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')) as { config: Layer; layers: Layer[] };
	const size = manifest.layers.reduce((sum, layer) => sum + layer.size, 0);
	const weights = manifest.layers.some((layer) => layer.mediaType.endsWith('.model'));
	// Cloud models have an entry but no weights.
	if (!weights) return null;
	const read = async (layer: Layer | undefined): Promise<string> =>
		layer && layer.size <= MAX_TEMPLATE_BYTES
			? fs.promises.readFile(path.join(folder, 'blobs', layer.digest.replace(':', '-')), 'utf8').catch(() => '')
			: '';
	const config = JSON.parse((await read(manifest.config)) || '{}') as { model_family?: string; parser?: string };
	const template = await read(manifest.layers.find((layer) => layer.mediaType.endsWith('.template')));
	return {
		serverId: 'ollama',
		name,
		chat: !/bert|embed/i.test(`${config.model_family ?? ''} ${name}`),
		// Newer models name a built-in parser and have no template of their own.
		tools: /\.Tools\b/.test(template) || Boolean(config.parser),
		thinking: false,
		vision: manifest.layers.some((layer) => layer.mediaType.endsWith('.projector')),
		size,
		asleep: true,
	};
}

/** The Ollama program, or null when it is not installed. */
export function findOllama(searchPath = fullPath(), platform: string = process.platform, env = process.env): string | null {
	const file = platform === 'win32' ? 'ollama.exe' : 'ollama';
	const folders = searchPath.split(path.delimiter).filter((folder) => path.isAbsolute(folder));
	if (platform === 'win32' && env.LOCALAPPDATA) folders.unshift(path.join(env.LOCALAPPDATA, 'Programs', 'Ollama'));
	if (platform === 'darwin') folders.push('/Applications/Ollama.app/Contents/Resources');
	return folders.map((folder) => path.join(folder, file)).find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * Coding agents cannot tell Ollama how much text to keep. Its usual 4096 tokens cut off
 * their instructions, so it gets more if there is memory for it. The user's own value wins.
 */
export function agentContext(memory = os.totalmem()): Record<string, string> {
	return memory >= 12e9 ? { OLLAMA_CONTEXT_LENGTH: '16384' } : {};
}

/** Starts Ollama without a window and waits until it answers. It keeps running, as if the user had started it. */
export async function startOllama(url: string, isUp: () => Promise<boolean>, signal: AbortSignal, program = findOllama()): Promise<void> {
	if (await isUp()) return;
	if (!program) throw new Error('Ollama is not installed, or Butler cannot find it. Start it yourself, then try again.');
	let failure = '';
	const child = spawn(program, ['serve'], {
		detached: true,
		stdio: 'ignore',
		windowsHide: true,
		env: { ...agentContext(), ...process.env, OLLAMA_HOST: new URL(url).host },
	});
	child.on('error', (error) => (failure = error.message));
	child.on('exit', (code) => (failure ||= `It stopped with code ${code}.`));
	child.unref();
	const end = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < end && !signal.aborted) {
		if (await isUp()) return;
		if (failure) break;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
	if (!signal.aborted) throw new Error(`Butler could not start Ollama. ${failure || 'It did not answer in time.'} Start it yourself, then try again.`);
}
