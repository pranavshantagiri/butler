import { moment, normalizePath, Notice, Plugin, WorkspaceLeaf } from 'obsidian';
import { ChatStore } from './chats';
import { Surroundings } from './context';
import { AgentState, agentStates, listPrograms } from './detect';
import { MeaningIndex } from './meaning';
import { createServers } from './providers';
import { ScanCache } from './scan';
import { ButlerSettings, ButlerSettingTab, DEFAULT_SETTINGS, loadSettings } from './settings';
import { openTerminal } from './terminal';
import { Project } from './tools';
import { errorText, ModelServer } from './types';
import { ChangeLog } from './undo';
import { ObsidianVault } from './vault';
import { ButlerView, VIEW_TYPE } from './view';

export default class ButlerPlugin extends Plugin {
	settings: ButlerSettings = DEFAULT_SETTINGS;
	vault!: ObsidianVault;
	log!: ChangeLog;
	chats!: ChatStore;
	meaning!: MeaningIndex;
	private promptCommands: string[] = [];
	/** Only one request runs at a time, also when two panels are open. */
	busy = false;
	/** Which coding agents are installed. */
	agentStates: Record<string, AgentState> = {};

	async onload(): Promise<void> {
		this.settings = loadSettings((await this.loadData()) as Partial<ButlerSettings> | null);
		this.vault = new ObsidianVault(this.app);
		this.log = new ChangeLog({
			read: () => this.readOwnFile('changes.json'),
			write: (text) => this.writeOwnFile('changes.json', text),
		});
		this.chats = new ChatStore({
			read: () => this.readOwnFile('chats.json'),
			write: (text) => this.writeOwnFile('chats.json', text),
		});
		// Read only when it is needed, because it can be large.
		this.meaning = new MeaningIndex({
			read: () => this.readOwnFile('meaning.json'),
			write: (text) => this.writeOwnFile('meaning.json', text),
		});
		await Promise.all([this.log.load(), this.chats.load()]);

		this.registerView(VIEW_TYPE, (leaf) => new ButlerView(leaf, this));
		this.addSettingTab(new ButlerSettingTab(this.app, this));
		this.addRibbonIcon('concierge-bell', 'Open Butler', () => void this.openPanel());
		this.addCommand({ id: 'open', name: 'Open panel', callback: () => void this.openPanel() });
		this.addCommand({ id: 'undo', name: 'Undo last changes', callback: () => void this.withPanel((view) => view.undo()) });
		this.addCommand({ id: 'new-chat', name: 'New chat', callback: () => void this.withPanel((view) => view.newChat()) });
		this.addCommand({
			id: 'ask-selection',
			name: 'Ask about the selected text',
			editorCheckCallback: (checking, editor) => {
				if (!editor.somethingSelected()) return false;
				if (!checking) void this.withPanel((view) => view.focusInput());
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on('editor-menu', (menu, editor) => {
				if (!editor.somethingSelected()) return;
				menu.addItem((item) =>
					item
						.setTitle('Ask Butler about this')
						.setIcon('concierge-bell')
						.setSection('selection')
						.onClick(() => void this.withPanel((view) => view.focusInput())),
				);
				menu.addItem((item) =>
					item
						.setTitle('Use a saved prompt')
						.setIcon('text-cursor-input')
						.setSection('selection')
						.onClick(() => void this.withPanel((view) => view.pickPrompt(true))),
				);
			}),
		);
		this.addCommand({ id: 'fix-tables', name: 'Turn drawn tables into real ones', callback: () => void this.withPanel((view) => view.fixTables()) });
		this.addCommand({
			id: 'project-to-notes',
			name: 'Turn a project into notes',
			callback: () => void this.withPanel((view) => view.pickProject()),
		});
		this.addCommand({ id: 'related-notes', name: 'Find related notes', callback: () => void this.withPanel((view) => view.relatedNotes()) });
		this.addCommand({ id: 'use-prompt', name: 'Use a saved prompt', callback: () => void this.withPanel((view) => view.pickPrompt(true)) });
		this.registerPrompts();
		this.addCommand({ id: 'open-terminal', name: 'Open terminal in vault folder', callback: () => void this.openTerminal() });
	}

	/** Makes a command of each saved prompt, so that it can have a hotkey. */
	registerPrompts(): void {
		for (const id of this.promptCommands) this.removeCommand(id);
		this.promptCommands = [];
		for (const { id, name, text } of this.settings.prompts) {
			if (!name || !text.trim()) continue;
			this.promptCommands.push(`prompt-${id}`);
			this.addCommand({ id: `prompt-${id}`, name: `Prompt: ${name}`, callback: () => void this.withPanel((view) => view.runPrompt(text)) });
		}
	}

	startMeaning(): Promise<void> {
		return this.withPanel((view) => view.startMeaning());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	servers(): ModelServer[] {
		return createServers(this.settings, (id) => {
			const secret = this.settings.secrets[id];
			return (secret && this.app.secretStorage.getSecret(secret)) || '';
		});
	}

	/** Looks for installed coding agents again. Returns whether anything changed. */
	async detectAgents(): Promise<boolean> {
		const before = JSON.stringify(this.agentStates);
		this.agentStates = agentStates(await listPrograms());
		return JSON.stringify(this.agentStates) !== before;
	}

	isChatOpen(id: string, except: ButlerView): boolean {
		return this.app.workspace.getLeavesOfType(VIEW_TYPE).some(({ view }) => view instanceof ButlerView && view !== except && view.openChatId === id);
	}

	today(): string {
		return moment().locale('en').format('dddd, YYYY-MM-DD');
	}

	async surroundings(): Promise<Surroundings> {
		return {
			dailyNote: await this.dailyNote(),
			instructions: this.settings.instructions,
		};
	}

	/** Where today's daily note belongs, from the settings of Daily notes or Periodic Notes. */
	private async dailyNote(): Promise<string> {
		const read = async (file: string): Promise<Record<string, unknown>> => {
			try {
				return JSON.parse(await this.app.vault.adapter.read(`${this.app.vault.configDir}/${file}`)) as Record<string, unknown>;
			} catch {
				return {};
			}
		};
		type Daily = { enabled?: boolean; folder?: string; format?: string };
		const [plugins, periodic] = await Promise.all([read('community-plugins.json'), read('plugins/periodic-notes/data.json')]);
		let daily = Array.isArray(plugins) && plugins.includes('periodic-notes') ? (periodic.daily as Daily | undefined) : undefined;
		if (!daily?.enabled) {
			if ((await read('core-plugins.json'))['daily-notes'] !== true) return '';
			daily = (await read('daily-notes.json'));
		}
		const name = moment().format(daily.format || 'YYYY-MM-DD');
		const file = normalizePath(`${daily.folder ?? ''}/${name}.md`);
		return `${file}${this.vault.find(file) ? '' : ' (does not exist yet)'}`;
	}

	projects(): Project[] {
		return this.settings.projects.filter((project) => project.name && project.folder);
	}

	async loadScanCache(): Promise<ScanCache> {
		try {
			return JSON.parse((await this.readOwnFile('scan-cache.json')) ?? '{}') as ScanCache;
		} catch {
			return {};
		}
	}

	saveScanCache(cache: ScanCache): Promise<void> {
		return this.writeOwnFile('scan-cache.json', JSON.stringify(cache));
	}

	async openTerminal(): Promise<void> {
		try {
			await openTerminal(this.vault.root, this.settings.linuxTerminal);
		} catch (error) {
			new Notice(`Could not open a terminal. ${errorText(error)}`);
		}
	}

	private async openPanel(): Promise<ButlerView | null> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			await leaf?.setViewState({ type: VIEW_TYPE, active: true });
		}
		if (!leaf) return null;
		await workspace.revealLeaf(leaf);
		return leaf.view instanceof ButlerView ? leaf.view : null;
	}

	private async withPanel(action: (view: ButlerView) => unknown): Promise<void> {
		const view = await this.openPanel();
		if (view) await action(view);
	}

	private ownPath(name: string): string {
		return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/${name}`;
	}

	private async readOwnFile(name: string): Promise<string | null> {
		const { adapter } = this.app.vault;
		const path = this.ownPath(name);
		return (await adapter.exists(path)) ? adapter.read(path) : null;
	}

	private async writeOwnFile(name: string, text: string): Promise<void> {
		await this.app.vault.adapter.write(this.ownPath(name), text);
	}
}
