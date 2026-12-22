import * as os from 'os';
import { AnthropicServer } from './anthropic';
import { checkLocalUrl, checkServerUrl } from './http';
import { OllamaServer } from './ollama';
import { OpenAiServer } from './openai';
import { ModelInfo, ModelServer } from './types';

/** The services and agents Butler knows. No Obsidian imports. */

export const CLOUD_SERVICES = [
	{ id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1' },
	{ id: 'anthropic', name: 'Anthropic', url: 'https://api.anthropic.com/v1' },
	{ id: 'gemini', name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai' },
	{ id: 'openrouter', name: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
	{ id: 'groq', name: 'Groq', url: 'https://api.groq.com/openai/v1' },
	{ id: 'mistral', name: 'Mistral', url: 'https://api.mistral.ai/v1' },
	{ id: 'deepseek', name: 'DeepSeek', url: 'https://api.deepseek.com/v1' },
	{ id: 'xai', name: 'xAI', url: 'https://api.x.ai/v1' },
];

export interface AgentPreset {
	id: string;
	name: string;
	command: string;
	/** The agent itself, if the command is a separate connector for it. */
	program?: string;
	/** How to get it, shown in settings. */
	install: string;
	/** What must be installed first. */
	needs?: string;
	/** What the user should know about its approvals. */
	approval: string;
	env?: () => Record<string, string>;
}

const OWN_RULES = 'Asks for approval according to its own settings.';

export const AGENT_PRESETS: AgentPreset[] = [
	{
		id: 'opencode',
		name: 'opencode',
		command: 'opencode acp',
		install: 'npm install -g opencode-ai',
		approval: 'Butler makes it ask before it edits files or runs commands.',
		env: openCodeEnv,
	},
	{
		id: 'pi',
		name: 'pi',
		command: 'pi-acp',
		program: 'pi',
		install: 'npm install -g @earendil-works/pi-coding-agent pi-acp',
		needs: 'Node.js 22 or later',
		approval: 'Never asks before it changes files or runs commands.',
	},
	{
		id: 'claude-code',
		name: 'Claude Code',
		command: 'claude-agent-acp',
		program: 'claude',
		install: 'npm install -g @agentclientprotocol/claude-agent-acp',
		needs: 'Node.js 22 or later',
		approval: OWN_RULES,
	},
	{
		id: 'codex',
		name: 'Codex',
		command: 'codex-acp',
		program: 'codex',
		install: 'npm install -g @agentclientprotocol/codex-acp',
		approval: OWN_RULES,
	},
	{ id: 'gemini-cli', name: 'Gemini CLI', command: 'gemini --acp', install: 'npm install -g @google/gemini-cli', approval: OWN_RULES },
	{ id: 'copilot', name: 'GitHub Copilot', command: 'copilot --acp', install: 'npm install -g @github/copilot', approval: OWN_RULES },
	{ id: 'qwen-code', name: 'Qwen Code', command: 'qwen --acp', install: 'npm install -g @qwen-code/qwen-code', approval: OWN_RULES },
	{ id: 'kimi-code', name: 'Kimi Code', command: 'kimi acp', install: 'npm install -g @moonshot-ai/kimi-code', approval: OWN_RULES },
	{ id: 'goose', name: 'Goose', command: 'goose acp', install: 'See block.github.io/goose', approval: OWN_RULES },
];

/** opencode edits without asking by default. This keeps the user's other settings. */
export function openCodeEnv(existing = process.env.OPENCODE_CONFIG_CONTENT): Record<string, string> {
	let config: Record<string, unknown> = {};
	try {
		config = JSON.parse(existing || '{}') as Record<string, unknown>;
	} catch {
		// An invalid value would not work in opencode either.
	}
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			...config,
			permission: { ...(config.permission as object), edit: 'ask', bash: 'ask', external_directory: 'ask' },
		}),
	};
}

export interface ServerSettings {
	ollamaUrl: string;
	lmStudioUrl: string;
	llamaCppUrl: string;
	showOllamaCloud: boolean;
	customServers: { id: string; name: string; url: string }[];
}

/** Builds the list of servers to ask for models. Addresses that are not valid are left out. */
export function createServers(settings: ServerSettings, keyFor: (id: string) => string): ModelServer[] {
	const servers: ModelServer[] = [];
	const add = (make: () => ModelServer) => {
		try {
			servers.push(make());
		} catch {
			// The settings tab shows what is wrong with an address.
		}
	};
	add(() => new OllamaServer(checkLocalUrl(settings.ollamaUrl), settings.showOllamaCloud));
	add(() => new OpenAiServer('lmstudio', 'LM Studio', checkLocalUrl(settings.lmStudioUrl)));
	add(() => new OpenAiServer('llamacpp', 'llama.cpp', checkLocalUrl(settings.llamaCppUrl)));
	for (const { id, name, url } of settings.customServers) {
		add(() => new OpenAiServer(id, name || url, checkServerUrl(url), keyFor(id)));
	}
	for (const { id, name, url } of CLOUD_SERVICES) {
		const key = keyFor(id);
		if (!key) continue;
		add(() => (id === 'anthropic' ? new AnthropicServer(key, url) : new OpenAiServer(id, name, url, key)));
	}
	return servers;
}

const REMOTE_CONTEXT_CAP = 100_000;
const REMOTE_CONTEXT_GUESS = 32_000;

/** How many tokens a request may use. Cloud requests are capped to keep the bill small. */
export function contextFor(server: ModelServer, model: ModelInfo, localSetting: number): number {
	if (server.local) return Math.min(localSetting, model.contextLength ?? localSetting);
	return Math.min(model.contextLength ?? REMOTE_CONTEXT_GUESS, REMOTE_CONTEXT_CAP);
}

/** How to install an agent. The command comes last so that it is easy to copy. */
export function installText({ needs, install }: AgentPreset): string {
	return `${needs ? `Needs ${needs}. ` : ''}${install.startsWith('npm') ? 'Run in a terminal: ' : ''}${install}`;
}

/** Whether a model probably needs more memory than this computer can spare. */
export function tooLarge({ size }: ModelInfo, memory = os.totalmem()): boolean {
	return size !== undefined && size > memory * 0.7;
}

/** The model to start with: one that can use notes, runs here and fits in memory, if there is one. */
export function firstModel(models: ModelInfo[], isLocal: (model: ModelInfo) => boolean, memory = os.totalmem()): ModelInfo | undefined {
	const chat = models.filter((m) => m.chat);
	const fitting = chat.filter((m) => !tooLarge(m, memory));
	return fitting.find((m) => m.tools && isLocal(m)) ?? fitting.find((m) => m.tools) ?? fitting[0] ?? chat[0];
}
