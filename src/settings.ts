import * as fs from 'fs';
import * as path from 'path';
import { App, Notice, PluginSettingTab, SecretComponent, Setting } from 'obsidian';
import { AgentState } from './detect';
import { checkLocalUrl, checkServerUrl } from './http';
import type ButlerPlugin from './main';
import { DEFAULT_PROMPTS, SavedPrompt } from './prompts';
import { AGENT_PRESETS, CLOUD_SERVICES, installText, ServerSettings } from './providers';
import { Project } from './tools';
import { errorText } from './types';

export type Selection = { type: 'model'; serverId: string; name: string } | { type: 'agent'; id: string };

export interface ButlerSettings extends ServerSettings {
	selection: Selection | null;
	/** 0 means that Butler chooses. */
	numCtx: number;
	think: boolean;
	autoApplyNew: boolean;
	sendOpenNote: boolean;
	saveChats: boolean;
	/** Added to every chat. */
	instructions: string;
	prompts: SavedPrompt[];
	/** Keep an index that finds notes by topic. */
	byMeaning: boolean;
	projects: Project[];
	linuxTerminal: string;
	/** Which entry of Obsidian's secret storage holds the key of a service. */
	secrets: Record<string, string>;
	/** Missing in settings saved by 1.0.0, which stored every agent as off. */
	findsAgents: boolean;
	/** Saved since the context length can be left to Butler. */
	sizesContext: boolean;
	/** An agent without a choice here is on when it is installed. */
	agents: Record<string, { enabled?: boolean; command?: string }>;
	customAgents: { id: string; name: string; command: string }[];
	/** The model and mode last chosen for each agent. */
	agentOptions: Record<string, Record<string, string>>;
}

export const DEFAULT_SETTINGS: ButlerSettings = {
	ollamaUrl: 'http://127.0.0.1:11434',
	lmStudioUrl: 'http://127.0.0.1:1234',
	llamaCppUrl: 'http://127.0.0.1:8080',
	showOllamaCloud: false,
	customServers: [],
	selection: null,
	numCtx: 0,
	think: false,
	autoApplyNew: false,
	sendOpenNote: true,
	saveChats: true,
	instructions: '',
	prompts: DEFAULT_PROMPTS,
	byMeaning: false,
	projects: [],
	linuxTerminal: '',
	secrets: {},
	findsAgents: true,
	sizesContext: true,
	agents: {},
	customAgents: [],
	agentOptions: {},
};

export interface ConfiguredAgent {
	id: string;
	name: string;
	command: string;
	install: string;
	approval: string;
	env: Record<string, string>;
}

/** Fills in what saved settings lack. */
export function loadSettings(saved: Partial<ButlerSettings> | null): ButlerSettings {
	const settings = { ...structuredClone(DEFAULT_SETTINGS), ...saved };
	if (saved && !saved.findsAgents) {
		for (const agent of Object.values(settings.agents)) if (!agent.enabled) delete agent.enabled;
	}
	// Before 1.4.0 this was saved for everyone, whether they chose it or not.
	if (saved && !saved.sizesContext && settings.numCtx === 16384) settings.numCtx = 0;
	settings.sizesContext = true;
	return settings;
}

/** The agents that are turned on, presets first. */
export function enabledAgents(settings: ButlerSettings, states: Record<string, AgentState>): ConfiguredAgent[] {
	const presets = AGENT_PRESETS.filter((preset) => settings.agents[preset.id]?.enabled ?? states[preset.id] === 'ready').map((preset) => ({
		id: preset.id,
		name: preset.name,
		command: settings.agents[preset.id]?.command || preset.command,
		install: installText(preset),
		approval: preset.approval,
		env: preset.env?.() ?? {},
	}));
	const custom = settings.customAgents
		.filter((agent) => agent.command.trim())
		.map((agent) => ({
			...agent,
			name: agent.name || agent.command,
			install: '',
			approval: 'Asks for approval according to its own settings.',
			env: {},
		}));
	return [...presets, ...custom];
}

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}`;

function checkProjectFolder(folder: string): void {
	if (!path.isAbsolute(folder)) throw new Error('Enter the full path of the folder.');
	if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error('There is no folder at this path.');
}

export class ButlerSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: ButlerPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const { settings } = this.plugin;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Your instructions')
			.setDesc('Butler follows these in every chat, for example “Write in British English” or “Put new tasks in Tasks/Inbox.md”.')
			.setClass('butler-instructions')
			.addTextArea((area) => area.setValue(settings.instructions).onChange((value) => this.store({ instructions: value })));
		new Setting(containerEl)
			.setName('Include the open note')
			.setDesc('Sends the name of the note you have open, and any text you selected in it. The rest is only sent if the model reads it. Models on this computer also get the text of short notes.')
			.addToggle((toggle) => toggle.setValue(settings.sendOpenNote).onChange((value) => this.store({ sendOpenNote: value })));
		new Setting(containerEl)
			.setName('Save chats')
			.setDesc('Keeps your last 30 chats in the plugin folder of this vault, including note text a model read.')
			.addButton((button) =>
				button.setButtonText('Delete saved chats').onClick(async () => {
					await this.plugin.chats.clear();
					new Notice('Deleted all saved chats.');
				}),
			)
			.addToggle((toggle) => toggle.setValue(settings.saveChats).onChange((value) => this.store({ saveChats: value })));
		new Setting(containerEl)
			.setName('Apply new notes and folders without asking')
			.setDesc('Edits, moves and deletions always ask. Coding agents follow their own rules.')
			.addToggle((toggle) => toggle.setValue(settings.autoApplyNew).onChange((value) => this.store({ autoApplyNew: value })));
		new Setting(containerEl)
			.setName('Let models think first')
			.setDesc('Slower, but often better. Only for models that support it.')
			.addToggle((toggle) => toggle.setValue(settings.think).onChange((value) => this.store({ think: value })));
		new Setting(containerEl)
			.setName('Context length for local models')
			.setDesc('In tokens. Leave it empty and Butler picks what fits your computer and the model. For servers other than Ollama, use the value set in the server.')
			.addText((text) => {
				text.inputEl.type = 'number';
				text.setPlaceholder('Automatic').setValue(settings.numCtx ? String(settings.numCtx) : '').onChange((value) => {
					const tokens = Math.round(Number(value));
					if (!value.trim() || tokens >= 2048) void this.store({ numCtx: value.trim() ? tokens : 0 });
				});
			});
		if (process.platform === 'linux') {
			new Setting(containerEl)
				.setName('Terminal command')
				.setDesc('Starts your terminal, for example gnome-terminal or konsole.')
				.addText((text) => text.setValue(settings.linuxTerminal).onChange((value) => this.store({ linuxTerminal: value })));
		}

		new Setting(containerEl)
			.setName('Find notes by meaning')
			.setDesc('Finds notes about a topic even if they use other words. An Ollama model on this computer reads your notes for it, and the index stays in the plugin folder.')
			.addToggle((toggle) =>
				toggle.setValue(settings.byMeaning).onChange(async (value) => {
					await this.store({ byMeaning: value });
					if (value) await this.plugin.startMeaning();
					else await this.plugin.meaning.clear();
				}),
			);

		this.addPrompts(containerEl);
		this.addLocalServers(containerEl);
		this.addCloudServices(containerEl);
		this.addAgents(containerEl);
		this.addProjects(containerEl);
	}

	private async detectAgents(): Promise<void> {
		if ((await this.plugin.detectAgents()) && this.containerEl.isShown()) this.display();
	}

	private async store(change: Partial<ButlerSettings>): Promise<void> {
		Object.assign(this.plugin.settings, change);
		await this.plugin.saveSettings();
	}

	/** A text field that shows what is wrong and only saves valid input. */
	private addChecked(
		setting: Setting,
		options: { value: string; placeholder: string; check: (value: string) => void; save: (value: string) => void },
	): void {
		const error = setting.infoEl.createDiv({ cls: 'butler-setting-error' });
		setting.addText((text) =>
			text
				.setPlaceholder(options.placeholder)
				.setValue(options.value)
				.onChange(async (value) => {
					const trimmed = value.trim();
					try {
						options.check(trimmed);
						error.setText('');
					} catch (problem) {
						error.setText(errorText(problem));
						return;
					}
					options.save(trimmed);
					await this.plugin.saveSettings();
				}),
		);
	}

	private addLocalServers(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		new Setting(containerEl)
			.setName('Local models')
			.setDesc('Models from these servers appear in the panel while the server is running. Nothing leaves this computer.')
			.setHeading();
		const fields = [
			['ollamaUrl', 'Ollama'],
			['lmStudioUrl', 'LM Studio'],
			['llamaCppUrl', 'llama.cpp'],
		] as const;
		for (const [key, name] of fields) {
			this.addChecked(new Setting(containerEl).setName(`${name} address`), {
				value: settings[key],
				placeholder: DEFAULT_SETTINGS[key],
				check: checkLocalUrl,
				save: (value) => (settings[key] = value),
			});
		}
		new Setting(containerEl)
			.setName('Show cloud models from Ollama')
			.setDesc('These run on Ollama’s computers, so your messages and the notes they read are sent there.')
			.addToggle((toggle) => toggle.setValue(settings.showOllamaCloud).onChange((value) => this.store({ showOllamaCloud: value })));
	}

	private addPrompts(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		new Setting(containerEl)
			.setName('Saved prompts')
			.setDesc('Type / in the message box to use one. Each is also a command, so you can give it a hotkey.')
			.setHeading()
			.addButton((button) =>
				button.setButtonText('Add prompt').onClick(async () => {
					settings.prompts.push({ id: newId('prompt'), name: '', text: '' });
					await this.plugin.saveSettings();
					this.display();
				}),
			);
		for (const prompt of settings.prompts) {
			const save = async () => {
				await this.plugin.saveSettings();
				this.plugin.registerPrompts();
			};
			new Setting(containerEl)
				.setClass('butler-prompt')
				.addText((text) =>
					text.setPlaceholder('Name').setValue(prompt.name).onChange(async (value) => {
						prompt.name = value.trim();
						await save();
					}),
				)
				.addTextArea((area) =>
					area.setPlaceholder('What Butler should do').setValue(prompt.text).onChange(async (value) => {
						prompt.text = value;
						await save();
					}),
				)
				.addExtraButton((button) =>
					button.setIcon('trash-2').setTooltip('Remove').onClick(async () => {
						settings.prompts.remove(prompt);
						await save();
						this.display();
					}),
				);
		}
	}

	private addSecret(setting: Setting, id: string): void {
		const { secrets } = this.plugin.settings;
		setting.addComponent((el) =>
			new SecretComponent(this.app, el).setValue(secrets[id] ?? '').onChange(async (value) => {
				if (value) secrets[id] = value;
				else delete secrets[id];
				await this.plugin.saveSettings();
			}),
		);
	}

	private addCloudServices(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		new Setting(containerEl)
			.setName('Cloud models')
			.setDesc(
				'Off until you add a key. Your messages and the notes a model reads are then sent to that service, which may charge you. Keys are kept in Obsidian’s secret storage.',
			)
			.setHeading();
		for (const { id, name } of CLOUD_SERVICES) this.addSecret(new Setting(containerEl).setName(`${name} key`), id);

		for (const server of settings.customServers) {
			const setting = new Setting(containerEl).setName(server.name || 'Other server');
			setting.addText((text) =>
				text
					.setPlaceholder('Name')
					.setValue(server.name)
					.onChange(async (value) => {
						server.name = value.trim();
						await this.plugin.saveSettings();
					}),
			);
			this.addChecked(setting, {
				value: server.url,
				placeholder: 'https://example.com/v1',
				check: checkServerUrl,
				save: (value) => (server.url = value),
			});
			this.addSecret(setting, server.id);
			setting.addExtraButton((button) =>
				button
					.setIcon('trash-2')
					.setTooltip('Remove')
					.onClick(async () => {
						settings.customServers.remove(server);
						delete settings.secrets[server.id];
						await this.plugin.saveSettings();
						this.display();
					}),
			);
		}
		new Setting(containerEl)
			.setName('Other servers')
			.setDesc('Any server with an OpenAI-compatible interface, on this computer or online. The key is optional.')
			.addButton((button) =>
				button.setButtonText('Add server').onClick(async () => {
					settings.customServers.push({ id: newId('server'), name: '', url: '' });
					await this.plugin.saveSettings();
					this.display();
				}),
			);
	}

	private addAgents(containerEl: HTMLElement): void {
		const { settings, agentStates } = this.plugin;
		void this.detectAgents();
		new Setting(containerEl)
			.setName('Coding agents')
			.setDesc(
				'Agents found on this computer appear in the panel. Butler starts one only when you choose it. These are separate programs that you install and sign in to yourself. They run in your vault folder with your permissions, can read files outside it, and may send data to their own service.',
			)
			.setHeading();
		for (const preset of AGENT_PRESETS) {
			const found = agentStates[preset.id];
			const state = settings.agents[preset.id] ?? {};
			const enabled = state.enabled ?? found === 'ready';
			const status =
				found === 'ready'
					? 'Found on this computer.'
					: `${found === 'needs-connector' ? 'Found, but its connector is missing.' : 'Not found.'} ${installText(preset)}`;
			const setting = new Setting(containerEl).setName(preset.name).setDesc(`${preset.approval} ${status}`);
			if (enabled) {
				setting.addText((text) =>
					text
						.setPlaceholder(preset.command)
						.setValue(state.command ?? '')
						.onChange(async (value) => {
							settings.agents[preset.id] = { ...settings.agents[preset.id], command: value.trim() };
							await this.plugin.saveSettings();
						}),
				);
			}
			setting.addToggle((toggle) =>
				toggle.setValue(enabled).onChange(async (value) => {
					settings.agents[preset.id] = { ...settings.agents[preset.id], enabled: value };
					await this.plugin.saveSettings();
					this.display();
				}),
			);
		}
		for (const agent of settings.customAgents) {
			const setting = new Setting(containerEl).setName(agent.name || 'Other agent');
			for (const [key, placeholder] of [['name', 'Name'], ['command', 'Command, such as my-agent --acp']] as const) {
				setting.addText((text) =>
					text
						.setPlaceholder(placeholder)
						.setValue(agent[key])
						.onChange(async (value) => {
							agent[key] = value.trim();
							await this.plugin.saveSettings();
						}),
				);
			}
			setting.addExtraButton((button) =>
				button
					.setIcon('trash-2')
					.setTooltip('Remove')
					.onClick(async () => {
						settings.customAgents.remove(agent);
						await this.plugin.saveSettings();
						this.display();
					}),
			);
		}
		new Setting(containerEl)
			.setName('Other agents')
			.setDesc('Any program that speaks the Agent Client Protocol.')
			.addButton((button) =>
				button.setButtonText('Add agent').onClick(async () => {
					settings.customAgents.push({ id: newId('agent'), name: '', command: '' });
					await this.plugin.saveSettings();
					this.display();
				}),
			);
	}

	private addProjects(containerEl: HTMLElement): void {
		const { settings } = this.plugin;
		new Setting(containerEl)
			.setName('Projects')
			.setDesc('Folders outside the vault that models may read, never change. Key files, dependencies and build output are skipped.')
			.setHeading();
		for (const project of settings.projects) {
			const setting = new Setting(containerEl).setName(project.name || 'New project');
			this.addChecked(setting, {
				value: project.name,
				placeholder: 'Name',
				check: (value) => {
					if (!value) throw new Error('Enter a name.');
					if (settings.projects.some((p) => p !== project && p.name.toLowerCase() === value.toLowerCase())) {
						throw new Error('Another project already has this name.');
					}
				},
				save: (value) => (project.name = value),
			});
			this.addChecked(setting, {
				value: project.folder,
				placeholder: process.platform === 'win32' ? 'C:\\Code\\my-project' : '/home/me/my-project',
				check: checkProjectFolder,
				save: (value) => (project.folder = value),
			});
			setting.addExtraButton((button) =>
				button
					.setIcon('trash-2')
					.setTooltip('Remove')
					.onClick(async () => {
						settings.projects.remove(project);
						await this.plugin.saveSettings();
						this.display();
					}),
			);
		}
		new Setting(containerEl).addButton((button) =>
			button.setButtonText('Add project').onClick(async () => {
				settings.projects.push({ name: '', folder: '' });
				await this.plugin.saveSettings();
				this.display();
			}),
		);
	}
}
