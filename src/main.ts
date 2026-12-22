import { Notice, Plugin, WorkspaceLeaf } from 'obsidian';
import { AgentState, agentStates, listPrograms } from './detect';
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
		await this.log.load();

		this.registerView(VIEW_TYPE, (leaf) => new ButlerView(leaf, this));
		this.addSettingTab(new ButlerSettingTab(this.app, this));
		this.addRibbonIcon('concierge-bell', 'Open Butler', () => void this.openPanel());
		this.addCommand({ id: 'open', name: 'Open panel', callback: () => void this.openPanel() });
		this.addCommand({ id: 'undo', name: 'Undo last changes', callback: () => void this.withPanel((view) => view.undo()) });
		this.addCommand({ id: 'new-chat', name: 'New chat', callback: () => void this.withPanel((view) => view.newChat()) });
		this.addCommand({
			id: 'project-to-notes',
			name: 'Turn a project into notes',
			callback: () => void this.withPanel((view) => view.pickProject()),
		});
		this.addCommand({ id: 'open-terminal', name: 'Open terminal in vault folder', callback: () => void this.openTerminal() });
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
