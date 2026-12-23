import * as path from 'path';
import { App, FuzzyMatch, FuzzySuggestModal, FileView, getAllTags, ItemView, Keymap, MarkdownView, Modal, moment, Notice, setIcon, Setting, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import { AcpAgent, AgentOption, AgentToolCall, PermissionOption } from './acp';
import { runAgent, StopReason } from './agent';
import { Chat, ChatItem, chatTitle } from './chats';
import { addedChars, agentPreamble, buildRequest, NAMED_NOTE_CHARS, namedNotes, OpenNote, SHORT_NOTE_CHARS, systemPrompt } from './context';
import { diffLines, DiffLine } from './diff';
import { parseReply, Part } from './format';
import { findLinks, Lookup, Target, wholeTarget } from './links';
import type ButlerPlugin from './main';
import { isTextFile } from './paths';
import { AGENT_PRESETS, contextFor, firstModel, installText, tooLarge } from './providers';
import { isOurNote, listEligibleFiles, rememberNote, scanProject } from './scan';
import { ConfiguredAgent, enabledAgents, Selection } from './settings';
import { compareSnapshots, Snapshot, takeSnapshot } from './snapshot';
import { Project, Proposal, Tools } from './tools';
import { ChatMessage, ChatRequest, errorText, ModelInfo, ModelServer, ServerOfflineError, ToolsUnsupportedError } from './types';
import { UndoPreview } from './undo';

export const VIEW_TYPE = 'butler-chat';

const REDRAW_MS = 100;
const PATIENCE_MS = 30000;
const MAX_CARD_LINES = 400;
const MAX_ADDED_NOTES = 10;
const TAGS_MS = 5000;
/** A panel that opens again soon goes on with the last chat. Later it starts a new one. */
const RESUME_MS = 12 * 60 * 60 * 1000;

const STOP_MESSAGES: Partial<Record<StopReason, string>> = {
	stopped: 'Stopped.',
	'too-long': 'The reply hit the length limit and was cut off. Nothing from it was run. Start a new chat or raise the context length in the settings.',
	'too-many-rounds': 'Stopped after 15 rounds. Send “continue” to go on.',
	'repeated-failure': 'Stopped because the same step failed twice.',
	'only-promised': 'Nothing was changed. The model did not do this, even when asked again. A larger model is more likely to manage it.',
};

const CARD_LABELS: Record<Proposal['kind'], string> = {
	create: 'New note',
	folder: 'New folder',
	edit: 'Edit',
	move: 'Move',
	delete: 'Delete',
};

const AGENT_VERBS: Record<string, string> = {
	read: 'Read',
	edit: 'Edited',
	delete: 'Deleted',
	move: 'Moved',
	search: 'Searched in',
};

interface Choice {
	label: string;
	/** Where it runs, or why it cannot be used. */
	note: string;
	selection: Selection;
	problem?: string;
}

/** Builds the message for a context size, with the text of added notes or only their paths. */
type MakeRequest = (context: number, withText: boolean, local: boolean, canRead: boolean) => Promise<string>;

/** Coding agents manage their own context. This only limits a selection. */
const AGENT_CONTEXT = 32_000;

const baseName = (file: string) => path.posix.basename(file).replace(/\.md$/i, '');
const newChatId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export class ButlerView extends ItemView {
	private messagesEl!: HTMLElement;
	private pickerEl!: HTMLButtonElement;
	private pickerTextEl!: HTMLElement;
	private agentOptionsEl!: HTMLElement;
	private privacyEl!: HTMLElement;
	private startEl: HTMLElement | null = null;
	private contextEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private sendEl!: HTMLButtonElement;
	private undoEl!: HTMLButtonElement;

	private servers: ModelServer[] = [];
	private models: ModelInfo[] = [];
	private history: ChatMessage[] = [];
	private chatId = newChatId();
	private items: ChatItem[] = [];
	/** Notes the user added to the next message. */
	private added: string[] = [];
	/** The open note, if only its name went along because it is long. */
	private unread = '';
	/** The last note the user was told this about. */
	private toldUnread = '';
	/** The open note the user does not want to send. */
	private leftOut = '';
	private sentSelection = '';
	private sentText = '';
	private contextTimer = 0;
	private tags = new Set<string>();
	private tagsAt = 0;
	private lastTitle: { el: HTMLElement; text: string } | null = null;
	private lastReply: { el: HTMLElement; text: string } | null = null;
	/** Waits until a stopped request has ended. */
	private afterTask: (() => void) | null = null;
	private stop: AbortController | null = null;
	private agent: { id: string; client: AcpAgent } | null = null;
	private agentKnowsChat = false;
	private snapshot: Snapshot | undefined;
	private refreshes = 0;
	/** Tells the model about an undo, which it cannot see by itself. */
	private undone = false;
	private reply: StreamedText | null = null;
	private thinking: StreamedText | null = null;
	private waitTimer = 0;
	private waitEl: HTMLElement | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: ButlerPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Butler';
	}

	getIcon(): string {
		return 'concierge-bell';
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('butler');

		const header = contentEl.createDiv({ cls: 'butler-header' });
		this.iconButton(header, 'folder-input', 'Turn a project into notes', () => this.pickProject());
		this.iconButton(header, 'square-terminal', 'Open terminal in vault folder', () => void this.plugin.openTerminal());
		this.undoEl = this.iconButton(header, 'undo-2', 'Undo last changes', () => void this.undo());
		this.iconButton(header, 'history', 'Earlier chats', () => this.pickChat());
		this.iconButton(header, 'square-pen', 'New chat', () => this.newChat());

		this.messagesEl = contentEl.createDiv({ cls: 'butler-messages', attr: { role: 'log', 'aria-label': 'Conversation' } });

		const footer = contentEl.createDiv({ cls: 'butler-footer' });
		const box = footer.createDiv({ cls: 'butler-box' });
		this.contextEl = box.createDiv({ cls: 'butler-context' });
		this.inputEl = box.createEl('textarea', { attr: { rows: '1', placeholder: 'Ask about your notes. Type @ to add one', 'aria-label': 'Message' } });
		this.registerDomEvent(this.inputEl, 'input', (event) => {
			this.fitInput();
			const before = this.inputEl.value.slice(0, this.inputEl.selectionStart);
			if ((event as InputEvent).data === '@' && /(^|\s)@$/.test(before)) this.pickNote(true);
		});
		this.registerDomEvent(this.inputEl, 'keydown', (event) => {
			// While an input method is composing, Enter picks a word.
			if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
			event.preventDefault();
			if (!this.stop) void this.send();
		});
		const row = box.createDiv({ cls: 'butler-footer-row' });
		this.pickerEl = row.createEl('button', { cls: 'butler-picker', attr: { 'aria-label': 'Choose a model or agent' } });
		this.pickerTextEl = this.pickerEl.createSpan({ text: 'Looking for models…' });
		setIcon(this.pickerEl.createSpan({ cls: 'butler-picker-icon' }), 'chevron-down');
		this.registerDomEvent(this.pickerEl, 'click', () => this.pickModel());
		this.iconButton(row, 'at-sign', 'Add a note', () => this.pickNote(false));
		this.iconButton(row, 'refresh-cw', 'Refresh models', () => void this.refresh());
		this.sendEl = row.createEl('button', { cls: 'butler-send mod-cta' });
		this.registerDomEvent(this.sendEl, 'click', () => {
			if (this.stop) this.stop.abort();
			else void this.send();
		});
		this.agentOptionsEl = footer.createDiv({ cls: 'butler-agent-options' });
		this.privacyEl = footer.createDiv({ cls: 'butler-privacy' });
		this.registerEvent(
			this.app.workspace.on('file-open', () => {
				this.showContext();
				if (this.startEl) this.showStart();
			}),
		);
		this.registerDomEvent(this.contentEl.doc, 'selectionchange', () => {
			window.clearTimeout(this.contextTimer);
			this.contextTimer = window.setTimeout(() => this.showContext(), 200);
		});
		const last = this.plugin.chats.list()[0];
		if (last && Date.now() - last.updated < RESUME_MS && !this.plugin.isChatOpen(last.id, this)) this.showChat(last.id);
		this.showContext();
		this.setBusy(null);
		void this.refresh();
	}

	async onClose(): Promise<void> {
		this.stop?.abort();
		this.closeAgent();
		this.endWait();
		window.clearTimeout(this.contextTimer);
	}

	get openChatId(): string {
		return this.chatId;
	}

	private iconButton(parent: HTMLElement, icon: string, label: string, action: () => void): HTMLButtonElement {
		const button = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
		setIcon(button, icon);
		this.registerDomEvent(button, 'click', action);
		return button;
	}

	/** Grows the message box with its text, up to the height set in the styles. */
	private fitInput(): void {
		this.inputEl.setCssProps({ '--butler-input-height': 'auto' });
		this.inputEl.setCssProps({ '--butler-input-height': `${this.inputEl.scrollHeight}px` });
	}

	/** What an empty chat shows: things to ask, or how to get started. */
	private showStart(): void {
		this.clearStart();
		if (this.messagesEl.childElementCount) return;
		const start = (this.startEl = this.messagesEl.createDiv({ cls: 'butler-start' }));
		setIcon(start.createDiv({ cls: 'butler-start-icon' }), 'concierge-bell');
		const agents = this.agents().map((agent) => agent.name);
		if (!this.selected() && !this.models.some((model) => model.chat) && !agents.length) {
			start.createDiv({ cls: 'butler-start-title', text: 'Connect a model to begin' });
			const list = start.createEl('ul');
			list.createEl('li', { text: 'On this computer: start Ollama, LM Studio or llama.cpp.' });
			list.createEl('li', { text: 'Online: add a key for a cloud service in the settings.' });
			list.createEl('li', { text: 'Coding agent: install one, such as opencode.' });
			start.createDiv({ cls: 'butler-start-text', text: 'Then press refresh next to the model name.' });
			return;
		}
		if (!this.selected()) {
			start.createDiv({ cls: 'butler-start-title', text: 'Choose who to work with' });
			const names = agents.length ? `No model is running, but ${agents.join(' and ')} can help.` : 'Pick a model for this chat.';
			start.createDiv({ cls: 'butler-start-text', text: names });
			const button = start.createEl('button', { cls: 'mod-cta', text: 'Choose' });
			button.addEventListener('click', () => this.pickModel());
			return;
		}
		start.createDiv({ cls: 'butler-start-title', text: 'What can I do for you?' });
		const open = this.openNote();
		const ideas = open?.selection
			? ['Rewrite the selected text to be clearer', 'Fix the spelling and grammar of the selected text', 'Summarize the selected text']
			: open
				? ['Summarize this note', 'List the open tasks in this note', 'Find my notes about ']
				: ['Find my notes about ', 'Create a note called '];
		for (const text of ideas) {
			const button = start.createEl('button', { cls: 'butler-idea', text: text.endsWith(' ') ? `${text.trim()}…` : text });
			button.addEventListener('click', () => {
				this.inputEl.value = text;
				this.fitInput();
				this.inputEl.focus();
			});
		}
	}

	// What goes along with a message

	/** The note in the main area, with the text selected in it. Null when it should not be sent. */
	private openNote(): OpenNote | null {
		if (!this.plugin.settings.sendOpenNote) return null;
		const { workspace } = this.app;
		const view = workspace.getMostRecentLeaf(workspace.rootSplit)?.view;
		const file = view instanceof FileView ? view.file : null;
		if (!file || !isTextFile(file.path) || file.path === this.leftOut) return null;
		const selection = view instanceof MarkdownView && view.getMode() === 'source' ? view.editor.getSelection() : '';
		return { path: file.path, selection: selection.trim() ? selection : '' };
	}

	/** Shows what goes along with the next message. */
	private showContext(): void {
		const open = this.openNote();
		const words = open?.selection ? open.selection.trim().split(/\s+/).length : 0;
		const selected = words ? `, ${words} ${words === 1 ? 'word' : 'words'} selected` : '';
		const chips = [
			...(open ? [{ path: open.path, text: `${baseName(open.path)}${selected}`, icon: words ? 'text-select' : 'file-text', remove: () => (this.leftOut = open.path) }] : []),
			...this.added.map((path) => ({ path, text: baseName(path), icon: 'at-sign', remove: () => void this.added.remove(path) })),
		];
		const state = JSON.stringify(chips);
		if (this.contextEl.dataset.state === state) return;
		this.contextEl.dataset.state = state;
		this.contextEl.empty();
		for (const { path, text, icon, remove } of chips) {
			const chip = this.contextEl.createDiv({ cls: 'butler-chip', attr: { title: path } });
			setIcon(chip.createSpan({ cls: 'butler-chip-icon' }), icon);
			chip.createSpan({ cls: 'butler-chip-text', text });
			const button = chip.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': `Leave out ${baseName(path)}` } });
			setIcon(button, 'x');
			button.addEventListener('click', () => {
				remove();
				this.showContext();
				this.inputEl.focus();
			});
		}
		if (this.startEl) this.showStart();
	}

	private pickNote(typed: boolean): void {
		if (this.added.length >= MAX_ADDED_NOTES) {
			new Notice(`You can add up to ${MAX_ADDED_NOTES} notes to a message.`);
			return;
		}
		const caret = this.inputEl.selectionStart;
		const files = this.app.vault
			.getFiles()
			.filter((file) => isTextFile(file.path) && !this.added.includes(file.path))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
		new PickModal(this.app, 'Add a note to your message', files, (f) => baseName(f.path), (file) => {
			if (typed) {
				const { value } = this.inputEl;
				if (value[caret - 1] === '@') this.inputEl.value = value.slice(0, caret - 1) + value.slice(caret);
				this.fitInput();
			}
			this.added.push(file.path);
			this.showContext();
			this.inputEl.focus();
		}, (f) => (f.parent && !f.parent.isRoot() ? f.parent.path : '')).open();
	}

	/** Called from the editor menu. The selection is picked up by itself. */
	focusInput(): void {
		this.leftOut = '';
		this.showContext();
		this.inputEl.focus();
	}

	// Choosing a model or agent

	async refresh(): Promise<void> {
		const run = ++this.refreshes;
		const detected = this.plugin.detectAgents();
		const servers = this.plugin.servers();
		const problems: string[] = [];
		const lists = await Promise.all(
			servers.map(async (server) => {
				try {
					return await server.listModels();
				} catch (error) {
					// A local server that is not running is normal. A refused key is not.
					if (!(error instanceof ServerOfflineError && server.local) && !['lmstudio', 'llamacpp'].includes(server.id)) {
						problems.push(`${server.name}: ${errorText(error)}`);
					}
					return [];
				}
			}),
		);
		await detected;
		if (run !== this.refreshes) return;
		const chatOnly = new Set(this.models.filter((m) => m.chat && !m.tools).map((m) => `${m.serverId} ${m.name}`));
		this.servers = servers;
		this.models = lists.flat().map((m) => (chatOnly.has(`${m.serverId} ${m.name}`) ? { ...m, tools: false } : m));
		for (const problem of problems) this.addNotice(problem, true);

		if (!this.selected()) {
			const first = firstModel(this.models, (m) => this.server(m)?.local === true);
			if (first) this.plugin.settings.selection = { type: 'model', serverId: first.serverId, name: first.name };
		}
		this.showSelection();
	}

	private agents(): ConfiguredAgent[] {
		return enabledAgents(this.plugin.settings, this.plugin.agentStates);
	}

	private server(model: ModelInfo): ModelServer | undefined {
		return this.servers.find((server) => server.id === model.serverId);
	}

	/** The chosen model or agent, or null if it is not available now. */
	private selected(): { model: ModelInfo; server: ModelServer } | { agent: ConfiguredAgent } | null {
		const { selection } = this.plugin.settings;
		if (selection?.type === 'agent') {
			const agent = this.agents().find((a) => a.id === selection.id);
			return agent ? { agent } : null;
		}
		const model = selection && this.models.find((m) => m.serverId === selection.serverId && m.name === selection.name);
		const server = model && this.server(model);
		return model && server ? { model, server } : null;
	}

	private showSelection(): void {
		const selected = this.selected();
		if (!selected) {
			this.pickerTextEl.setText('Choose a model');
			this.privacyEl.setText('');
		} else if ('agent' in selected) {
			this.pickerTextEl.setText(selected.agent.name);
			this.privacyEl.setText(`${selected.agent.name} decides what it sends online.`);
		} else {
			const { model, server } = selected;
			const cloud = !server.local || /[-:]cloud$/i.test(model.name);
			this.pickerTextEl.setText(`${model.name}${model.tools ? '' : ' (chat only)'}`);
			this.privacyEl.setText(cloud ? `Sent to ${server.name}, including notes it reads.` : 'Stays on this computer.');
		}
		const agentId = selected && 'agent' in selected ? selected.agent.id : null;
		if (this.startEl || !this.messagesEl.childElementCount) this.showStart();
		this.showAgentOptions(this.agent && this.agent.id === agentId ? this.agent.client.options : []);
	}

	private pickModel(): void {
		if (this.stop) return;
		const choices: Choice[] = [];
		for (const server of this.servers) {
			for (const model of this.models.filter((m) => m.serverId === server.id)) {
				const notes = [server.name];
				if (!model.chat) notes.push('cannot chat');
				else if (!model.tools) notes.push('chat only, cannot use notes');
				if (tooLarge(model)) notes.push('may be too large for this computer');
				choices.push({
					label: model.name,
					note: notes.join(', '),
					selection: { type: 'model', serverId: server.id, name: model.name },
					...(model.chat ? {} : { problem: `${model.name} cannot chat.` }),
				});
			}
		}
		for (const agent of this.agents()) {
			choices.push({ label: agent.name, note: 'Coding agent', selection: { type: 'agent', id: agent.id } });
		}
		for (const preset of AGENT_PRESETS) {
			const { id, name } = preset;
			if (this.plugin.agentStates[id] !== 'needs-connector' || this.plugin.settings.agents[id]?.enabled !== undefined) continue;
			choices.push({
				label: name,
				note: 'Coding agent, needs a connector',
				selection: { type: 'agent', id },
				problem: `${name} is installed, but Butler needs a connector to talk to it. Press refresh after installing it. ${installText(preset)}`,
			});
		}
		new PickModal(this.app, 'Choose a model or agent', choices, (c) => c.label, (choice) => {
			if (choice.problem) {
				this.addNotice(choice.problem);
				return;
			}
			void this.choose(choice.selection);
		}, (c) => c.note).open();
	}

	private async choose(selection: Selection): Promise<void> {
		if (this.stop) return;
		this.plugin.settings.selection = selection;
		await this.plugin.saveSettings();
		if (this.agent && !(selection.type === 'agent' && selection.id === this.agent.id)) this.closeAgent();
		this.showSelection();
		const selected = this.selected();
		if (selected && 'agent' in selected && !this.agent) {
			this.addNotice(`${selected.agent.name}: ${selected.agent.approval} Undo covers text files it changes in this vault.`);
			await this.task(async () => {
				await this.connect(selected.agent);
			});
		}
	}

	private showAgentOptions(options: AgentOption[]): void {
		this.agentOptionsEl.empty();
		for (const option of options) {
			const current = option.choices.find((c) => c.value === option.value)?.name ?? option.value;
			const button = this.agentOptionsEl.createEl('button', { text: `${option.name}: ${current}` });
			button.addEventListener('click', () => {
				if (this.stop) return;
				new PickModal(this.app, option.name, option.choices, (c) => c.name, (choice) => {
					void this.task(async () => {
						const { agent } = this;
						if (!agent) return;
						await agent.client.setOption(option.id, choice.value);
						(this.plugin.settings.agentOptions[agent.id] ??= {})[option.id] = choice.value;
						await this.plugin.saveSettings();
					});
				}).open();
			});
		}
	}

	// Running requests

	private setBusy(stop: AbortController | null): void {
		this.stop = stop;
		this.plugin.busy = stop !== null;
		setIcon(this.sendEl, stop ? 'square' : 'arrow-up');
		this.sendEl.setAttr('aria-label', stop ? 'Stop' : 'Send');
		this.sendEl.toggleClass('mod-warning', stop !== null);
		this.undoEl.disabled = stop !== null || !this.plugin.log.canUndo;
	}

	/** Runs one thing at a time and shows errors in the chat. */
	private async task(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.plugin.busy) {
			new Notice('Butler is still busy.');
			return;
		}
		const stop = new AbortController();
		this.setBusy(stop);
		try {
			await work(stop.signal);
		} catch (error) {
			if (stop.signal.aborted) this.addNotice('Stopped.');
			else this.addNotice(errorText(error), true);
		} finally {
			this.endWait();
			this.finishReply();
			this.setBusy(null);
			this.showSelection();
			this.saveChat();
			const after = this.afterTask;
			this.afterTask = null;
			after?.();
		}
	}

	private async send(): Promise<void> {
		const text = this.inputEl.value.trim();
		if (!text || this.plugin.busy) return;
		const selected = this.selected();
		if (!selected) {
			this.addNotice('Choose a model first. If the list is empty, start your model server and press refresh.', true);
			return;
		}
		const open = this.openNote();
		const added = this.added;
		const label = [...(open ? [open.selection ? `${baseName(open.path)} (selected text)` : baseName(open.path)] : []), ...added.map(baseName)].join(', ');
		this.inputEl.value = '';
		this.fitInput();
		this.added = [];
		this.showContext();
		this.lastReply = null;
		this.addUserMessage(text, label);
		this.items.push({ kind: 'user', text, ...(label ? { label } : {}) });
		this.scrollDown(true);
		this.saveChat();
		const { undone } = this;
		this.undone = false;
		const request = async (context: number, withText: boolean, local: boolean, canRead: boolean): Promise<string> => {
			const selection = open?.selection ? `${open.path}\n${open.selection}` : '';
			const sameSelection = selection !== '' && selection === this.sentSelection;
			this.sentSelection = selection;
			// On this computer the note itself costs nothing, and small models often forget to read it.
			const whole = open && local && !added.includes(open.path) ? await this.plugin.vault.read(open.path) : null;
			const short = whole !== null && whole.length <= SHORT_NOTE_CHARS;
			const full = open && short ? { ...open, text: whole } : open && whole !== null && !open.selection ? { ...open, textLeftOut: canRead } : open;
			this.unread = open && full?.textLeftOut ? open.path : '';
			const sent = open && short ? `${open.path}\n${whole}` : '';
			const sameText = sent !== '' && sent === this.sentText;
			if (sent) this.sentText = sent;
			const notes = await Promise.all(
				added.map(async (path) => {
					const content = withText ? await this.plugin.vault.read(path) : null;
					return content === null ? { path } : { path, text: content };
				}),
			);
			const others = local && canRead ? this.plugin.vault.textFiles().map(({ path }) => path) : [];
			const named = namedNotes(text, others.filter((path) => path !== open?.path && !added.includes(path)));
			const only = named.length === 1 ? await this.plugin.vault.read(named[0]!) : null;
			const namedText = only !== null && only.length <= NAMED_NOTE_CHARS ? only : undefined;
			return buildRequest({ text, today: this.plugin.today(), open: full, sameSelection, sameText, notes, named, namedText, undone, maxChars: addedChars(context) });
		};
		await this.task(async (signal) => {
			if ('agent' in selected) await this.runCodingAgent(selected.agent, request, text, signal);
			else await this.runModel(selected, request, text, signal);
		});
		this.addReplyActions(this.lastReply);
	}

	private async runModel(
		{ model, server }: { model: ModelInfo; server: ModelServer },
		request: MakeRequest,
		label: string,
		signal: AbortSignal,
	): Promise<void> {
		this.plugin.log.beginRequest(label);
		const tools = new Tools({
			vault: this.plugin.vault,
			log: this.plugin.log,
			projects: () => this.plugin.projects(),
			autoApplyNew: () => this.plugin.settings.autoApplyNew,
			approve: (proposal) => this.askProposal(proposal, signal),
			onActivity: (message) => this.addActivity(message),
		});
		const { think, numCtx } = this.plugin.settings;
		const context = contextFor(server, model, numCtx);
		const surroundings = await this.plugin.surroundings();
		this.history.push({ role: 'user', content: await request(context, true, server.local && !/[-:]cloud$/i.test(model.name), model.tools) });
		const run = () =>
			runAgent({
				systemPrompt: systemPrompt(model.tools, surroundings),
				history: this.history,
				tools: model.tools ? tools.schemas() : [],
				context,
				signal,
				chat: async (messages, maxTokens, onText) => {
					this.beginWait(model.name);
					const options: ChatRequest = {
						model,
						messages: model.tools ? messages : withoutTools(messages),
						...(model.tools ? { tools: tools.schemas() } : {}),
						numCtx: context,
						maxTokens,
						think,
						signal,
						onText,
						onThinking: (chunk) => this.showThinking(chunk),
					};
					try {
						return await server.chat(options);
					} finally {
						this.endWait();
					}
				},
				execute: async (call) => {
					const outcome = await tools.execute(call);
					// A new note can be opened from its card once it exists.
					if (this.lastTitle) this.drawText(this.lastTitle.el, this.lastTitle.text);
					return outcome;
				},
				settled: () => tools.settled,
				onRetry: () => this.addActivity('Nothing was done yet, so Butler asked again'),
				onText: (chunk) => this.showReply(chunk),
				onReply: (content) => this.finishReply(content),
			});
		let reason: StopReason;
		try {
			reason = await run();
		} catch (error) {
			if (!(error instanceof ToolsUnsupportedError)) throw error;
			model.tools = false;
			this.showSelection();
			this.addNotice(`${model.name} does not support tools, so it can chat but not read or change notes.`);
			reason = await run();
		}
		const last = this.history[this.history.length - 1];
		if (reason === 'done' && !last?.content.trim()) this.addNotice('The model sent an empty reply.');
		const message = STOP_MESSAGES[reason];
		if (message) this.addNotice(message);
		const start = this.history.map((m) => m.role).lastIndexOf('user');
		const usedTools = this.history.slice(start).some((m) => m.role === 'tool');
		if (reason === 'done' && this.unread && !usedTools && this.toldUnread !== this.unread) {
			this.toldUnread = this.unread;
			this.addNotice(`The model answered without reading ${baseName(this.unread)}, which is too long to send along each time. To include its text, type @ and choose it.`);
		}
	}

	// Coding agents

	private async connect(config: ConfiguredAgent): Promise<AcpAgent> {
		if (this.agent?.id === config.id && this.agent.client.running) return this.agent.client;
		this.closeAgent();
		this.beginWait(config.name);
		const client = new AcpAgent(config.name, config.command, this.plugin.vault.root, config.env, {
			onText: (chunk) => this.showReply(chunk),
			onThinking: (chunk) => this.showThinking(chunk),
			onToolCall: (call) => {
				if (call.status !== 'completed' && call.status !== 'failed') return;
				this.finishReply();
				const files = this.describeFiles(call);
				const what = files && AGENT_VERBS[call.kind] ? `${AGENT_VERBS[call.kind]} ${files}` : call.title || call.kind;
				this.addActivity(`${what}${call.status === 'failed' ? ' (failed)' : ''}`);
			},
			onOptions: (options) => this.showAgentOptions(options),
			onPermission: (call, options) => this.askPermission(call, options),
		});
		this.agent = { id: config.id, client };
		try {
			await client.start(this.plugin.manifest.version);
			for (const [id, value] of Object.entries(this.plugin.settings.agentOptions[config.id] ?? {})) {
				const option = client.options.find((o) => o.id === id);
				if (option && option.value !== value && option.choices.some((c) => c.value === value)) await client.setOption(id, value);
			}
			return client;
		} catch (error) {
			this.closeAgent();
			const install = config.install ? `\nIf it is not installed yet: ${config.install}` : '';
			throw new Error(`${errorText(error)}${install}`);
		} finally {
			this.endWait();
		}
	}

	private closeAgent(): void {
		this.agent?.client.dispose();
		this.agent = null;
		this.agentKnowsChat = false;
	}

	private async runCodingAgent(config: ConfiguredAgent, request: MakeRequest, label: string, signal: AbortSignal): Promise<void> {
		const { vault, log } = this.plugin;
		const client = await this.connect(config);
		const fresh = !this.agentKnowsChat;
		// An agent that just started has not seen an earlier selection.
		if (fresh) this.sentSelection = '';
		if (signal.aborted) {
			this.addNotice('Stopped.');
			return;
		}
		await vault.saveOpenEditors();
		const before = await takeSnapshot(vault.root, vault.configDir, this.snapshot);
		try {
			const message = await request(AGENT_CONTEXT, false, false, true);
			const preamble = fresh ? agentPreamble(await this.plugin.surroundings(), this.history) : '';
			this.agentKnowsChat = true;
			// Kept so that a model or another agent can go on with this chat.
			this.history.push({ role: 'user', content: message });
			this.beginWait(config.name);
			const reason = await client.prompt(preamble + message, signal);
			if (reason === 'cancelled') this.addNotice('Stopped.');
			else if (reason === 'max_tokens') this.addNotice('The reply hit the length limit and was cut off.');
			else if (reason === 'refusal') this.addNotice(`${config.name} declined this request.`);
		} finally {
			this.finishReply();
			const { text } = this.lastReply ?? { text: '' };
			if (text) this.history.push({ role: 'assistant', content: text });
			this.snapshot = await takeSnapshot(vault.root, vault.configDir, before);
			const { changes, notUndoable } = compareSnapshots(before, this.snapshot);
			if (changes.length) {
				log.beginRequest(label, true);
				await log.recordDone(changes);
				this.addNotice(`Changed: ${changes.map((c) => ('path' in c ? c.path : c.to)).join(', ')}`);
			}
			if (notUndoable.length) this.addNotice(`These changes cannot be undone here: ${notUndoable.join(', ')}`, true);
		}
	}

	private describeFiles(call: AgentToolCall): string {
		const { root } = this.plugin.vault;
		const show = (file: string) => {
			const relative = path.relative(root, path.resolve(root, file));
			const outside = relative.startsWith('..') || path.isAbsolute(relative);
			return outside ? `${file} (outside the vault)` : relative.split(path.sep).join('/') || 'the vault folder';
		};
		return [...new Set([...call.paths, ...call.diffs.map((d) => d.path)].map(show))].join(', ');
	}

	private askPermission(call: AgentToolCall, options: PermissionOption[]): Promise<string | null> {
		this.finishReply();
		this.endWait();
		const files = this.describeFiles(call);
		const { body, actions, finish } = this.addCard(call.kind === 'other' ? 'Permission' : call.kind, files || call.title);
		// The agent wrote the title itself, so it is shown next to the facts, not instead of them.
		if (files && !/[\\/]/.test(call.title)) body.createDiv({ cls: 'butler-card-note', text: call.title });
		if (call.command) body.createEl('pre', { text: call.command });
		for (const diff of call.diffs) addDiff(body, diffLines(diff.before, diff.after));
		return this.answer(
			actions,
			options.map((option) => ({
				text: option.name,
				value: option.optionId,
				cls: option.kind === 'allow_once' ? 'mod-cta' : '',
				result: option.name,
			})),
			this.stop?.signal,
			finish,
		);
	}

	// Cards

	private addCard(label: string, title: string): { body: HTMLElement; actions: HTMLElement; finish: (result: string) => void } {
		this.clearStart();
		const card = this.messagesEl.createEl('details', { cls: 'butler-card', attr: { open: '' } });
		const head = card.createEl('summary', { cls: 'butler-card-head' });
		const heading = head.createDiv({ cls: 'butler-card-heading' });
		heading.createDiv({ cls: 'butler-card-label', text: label });
		const titleEl = heading.createDiv({ cls: 'butler-card-title' });
		this.drawText(titleEl, title);
		this.lastTitle = { el: titleEl, text: title };
		const body = card.createDiv({ cls: 'butler-card-body' });
		const actions = card.createDiv({ cls: 'butler-card-actions' });
		return {
			body,
			actions,
			// An answered card folds to one line. A click opens it again.
			finish: (result) => {
				actions.remove();
				this.items.push({ kind: 'card', text: title, label, result });
				head.createSpan({ cls: 'butler-card-result', text: result });
				card.open = false;
			},
		};
	}

	/** Waits for a click. Resolves with null when the request is stopped. */
	private answer<T>(
		actions: HTMLElement,
		buttons: { text: string; value: T; cls: string; result: string }[],
		signal: AbortSignal | undefined,
		finish: (result: string) => void,
	): Promise<T | null> {
		return new Promise((resolve) => {
			const done = (value: T | null, result: string) => {
				signal?.removeEventListener('abort', onAbort);
				finish(result);
				resolve(value);
			};
			const onAbort = () => done(null, 'Stopped');
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener('abort', onAbort, { once: true });
			for (const { text, value, cls, result } of buttons) {
				const button = actions.createEl('button', { text, cls });
				button.addEventListener('click', () => done(value, result), { once: true });
			}
			this.scrollDown(true);
		});
	}

	private async askProposal(proposal: Proposal, signal: AbortSignal): Promise<boolean> {
		this.finishReply();
		const { body, actions, finish } = this.addCard(CARD_LABELS[proposal.kind], proposal.title);
		if (proposal.note) body.createDiv({ cls: 'butler-card-note', text: proposal.note });
		addDiff(body, proposal.lines);
		const isDelete = proposal.kind === 'delete';
		const approved = await this.answer(
			actions,
			[
				{ text: 'Reject', value: false, cls: '', result: 'Rejected' },
				{ text: isDelete ? 'Move to trash' : 'Apply', value: true, cls: isDelete ? 'mod-warning' : 'mod-cta', result: 'Approved' },
			],
			signal,
			finish,
		);
		return approved === true;
	}

	// Undo

	async undo(): Promise<void> {
		const { log, vault } = this.plugin;
		await this.task(async () => {
			const preview = await log.preview(vault);
			if (!preview) {
				this.addNotice('There is nothing to undo.');
				return;
			}
			if ((preview.conflicts.length || preview.external) && !(await confirmUndo(this.app, preview))) return;
			const { undone, notes } = await log.undoLast(vault);
			this.undone = true;
			this.snapshot = undefined;
			this.addNotice(`Undid ${undone} ${undone === 1 ? 'change' : 'changes'}${preview.label ? ` from “${preview.label}”` : ''}.`);
			for (const note of notes) this.addNotice(note);
		});
	}

	newChat(): void {
		this.whenIdle(() => {
			this.reset();
			this.showSelection();
			this.inputEl.focus();
		});
	}

	/** Stops a running request first, so that its last lines stay in its own chat. */
	private whenIdle(action: () => void): void {
		if (!this.stop) {
			action();
			return;
		}
		this.afterTask = action;
		this.stop.abort();
	}

	private reset(): void {
		this.history = [];
		this.items = [];
		this.chatId = newChatId();
		this.undone = false;
		this.sentSelection = '';
		this.sentText = '';
		this.leftOut = '';
		this.toldUnread = '';
		this.lastReply = null;
		this.closeAgent();
		this.messagesEl.empty();
		this.startEl = null;
	}

	// Saved chats

	private saveChat(): void {
		if (!this.plugin.settings.saveChats || !this.items.some((item) => item.kind === 'user')) return;
		const chat: Chat = { id: this.chatId, updated: Date.now(), items: this.items, history: this.history };
		this.plugin.chats.save(chat).catch((error: unknown) => new Notice(`Could not save this chat. ${errorText(error)}`));
	}

	private pickChat(): void {
		const chats = this.plugin.chats.list().filter((chat) => chat.id !== this.chatId);
		if (!chats.length) {
			new Notice('There are no earlier chats.');
			return;
		}
		new PickModal(this.app, 'Open an earlier chat', chats, chatTitle, (chat) => {
			this.whenIdle(() => {
				if (this.plugin.isChatOpen(chat.id, this)) {
					new Notice('This chat is open in another panel.');
					return;
				}
				this.showChat(chat.id);
				this.showSelection();
			});
		}, (chat) => moment(chat.updated).calendar()).open();
	}

	private showChat(id: string): void {
		const chat = this.plugin.chats.get(id);
		if (!chat) return;
		this.reset();
		this.chatId = chat.id;
		this.items = chat.items;
		this.history = chat.history;
		chat.items.forEach((item, i) => {
			if (item.kind === 'user') this.addUserMessage(item.text, item.label ?? '');
			else if (item.kind === 'card') this.addOldCard(item);
			else if (item.kind === 'assistant') {
				const el = this.addMessage('assistant');
				this.drawReply(el, item.text);
				const next = chat.items.slice(i + 1).find((later) => later.kind === 'user' || later.kind === 'assistant');
				if (next?.kind !== 'assistant') this.addReplyActions({ el, text: item.text });
			} else this.drawText(this.addMessage(item.kind), item.text);
		});
		this.scrollDown(true);
	}

	private addOldCard({ text, label, result }: ChatItem): void {
		const card = this.messagesEl.createDiv({ cls: 'butler-card' });
		const head = card.createDiv({ cls: 'butler-card-head' });
		const heading = head.createDiv({ cls: 'butler-card-heading' });
		heading.createDiv({ cls: 'butler-card-label', text: label });
		heading.createDiv({ cls: 'butler-card-title', text });
		head.createSpan({ cls: 'butler-card-result', text: result });
	}

	// Project to notes

	pickProject(): void {
		const projects = this.plugin.projects();
		if (!projects.length) {
			this.addNotice('Add a project folder in the Butler settings first.');
			return;
		}
		new PickModal(this.app, 'Choose a project', projects, (p) => p.name, (project) => {
			void this.task((signal) => this.scan(project, signal));
		}).open();
	}

	private async scan(project: Project, signal: AbortSignal): Promise<void> {
		const selected = this.selected();
		if (!selected || 'agent' in selected) {
			this.addNotice('Choose a model, not a coding agent, to turn a project into notes.', true);
			return;
		}
		const { model, server } = selected;
		const { vault, log } = this.plugin;
		const files = await listEligibleFiles(project.folder);
		if (!files.length) {
			this.addNotice(`There are no readable text files in ${project.name}.`);
			return;
		}
		const { body, actions, finish } = this.addCard('Project', project.name);
		const where = server.local ? '' : ` Their text is sent to ${server.name}.`;
		body.createDiv({ cls: 'butler-card-note', text: `${files.length} files to read with ${model.name}. Unchanged files are skipped.${where}` });
		const list = body.createEl('details');
		list.createEl('summary', { text: 'Show files' });
		list.createEl('pre', { text: files.join('\n') });
		const go = await this.answer(
			actions,
			[
				{ text: 'Cancel', value: false, cls: '', result: 'Cancelled' },
				{ text: 'Start', value: true, cls: 'mod-cta', result: 'Started' },
			],
			signal,
			finish,
		);
		if (!go) return;

		const cache = await this.plugin.loadScanCache();
		const context = contextFor(server, model, this.plugin.settings.numCtx);
		const progress = this.addActivity('Starting');
		const { notes, summarized, failed } = await scanProject({
			name: project.name,
			root: project.folder,
			files,
			modelKey: `${model.serverId}/${model.name}`,
			context,
			cache,
			signal,
			ask: async (system, user, format, maxTokens) => {
				const reply = await server.chat({
					model,
					messages: [
						{ role: 'system', content: system },
						{ role: 'user', content: user },
					],
					numCtx: context,
					maxTokens,
					think: false,
					format,
					signal,
				});
				return reply.content;
			},
			saveCache: () => this.plugin.saveScanCache(cache),
			onProgress: (message) => progress(message),
		});
		progress(`Read ${files.length} files, ${summarized} of them new or changed.`);
		if (failed.length) this.addNotice(`Could not summarize: ${failed.map((f) => f.path).join(', ')}`);

		log.beginRequest(`Notes for ${project.name}`);
		const tools = new Tools({
			vault,
			log,
			projects: () => [],
			autoApplyNew: () => false,
			approve: () => Promise.resolve(false),
			onActivity: () => undefined,
		});
		const folder = `Projects/${project.name.replace(/[\\/:*?"<>|]/g, '-').replace(/^\.+|[. ]+$/g, '') || 'Project'}`;
		for (const note of notes) {
			if (signal.aborted) return;
			const target = vault.find(`${folder}/${note.name}`)?.path ?? `${folder}/${note.name}`;
			const existing = await vault.read(target);
			if (existing === note.content) {
				this.addNotice(`${target} is up to date.`);
				continue;
			}
			if (existing !== null && !isOurNote(cache, project.folder, target, existing)) {
				this.addNotice(`Left ${target} alone because you edited it.`);
				continue;
			}
			const proposal =
				existing === null ? await tools.proposeNote(target, note.content) : tools.proposeReplace(target, existing, note.content);
			if (!(await this.askProposal(proposal, signal))) continue;
			this.addActivity(await proposal.apply());
			rememberNote(cache, project.folder, target, note.content);
			await this.plugin.saveScanCache(cache);
		}
	}

	// Messages. Replies get simple formatting only. Obsidian's own Markdown renderer
	// could load remote images and leak note content through their addresses.

	private addMessage(kind: 'user' | 'assistant' | 'notice' | 'error' | 'activity'): HTMLElement {
		this.clearStart();
		return this.messagesEl.createDiv({ cls: `butler-message butler-${kind}` });
	}

	private clearStart(): void {
		this.startEl?.remove();
		this.startEl = null;
	}

	private addUserMessage(text: string, label: string): void {
		const el = this.addMessage('user');
		this.drawText(el.createDiv(), text);
		if (label) el.createDiv({ cls: 'butler-user-context', text: `With ${label}` });
	}

	/** Copy and insert, below the last reply to a message. */
	private addReplyActions(reply: { el: HTMLElement; text: string } | null): void {
		if (!reply) return;
		const row = createDiv({ cls: 'butler-reply-actions' });
		reply.el.after(row);
		this.iconButton(row, 'copy', 'Copy', () => {
			navigator.clipboard.writeText(reply.text).then(
				() => new Notice('Copied.'),
				() => new Notice('Could not copy the reply.'),
			);
		});
		this.iconButton(row, 'text-cursor-input', 'Insert into the open note', () => this.insert(reply.text));
		this.scrollDown();
	}

	/** Puts text at the cursor, or in place of the selection. The editor's own undo takes it back. */
	private insert(text: string): void {
		const { workspace } = this.app;
		const view = workspace.getMostRecentLeaf(workspace.rootSplit)?.view;
		if (!(view instanceof MarkdownView) || view.getMode() !== 'source') {
			new Notice('Open a note in editing view first.');
			return;
		}
		view.editor.replaceSelection(text);
		new Notice(`Inserted into ${view.file ? baseName(view.file.path) : 'the note'}.`);
	}

	private addNotice(text: string, isError = false): void {
		this.items.push({ kind: isError ? 'error' : 'notice', text });
		const el = this.addMessage(isError ? 'error' : 'notice');
		this.drawText(el, text);
		if (isError) el.setAttr('role', 'alert');
		this.scrollDown();
	}

	/** Returns a function that changes the text. */
	private addActivity(text: string): (text: string) => void {
		const item: ChatItem = { kind: 'activity', text };
		this.items.push(item);
		const el = this.addMessage('activity');
		this.drawText(el, text);
		this.scrollDown();
		return (next) => {
			item.text = next;
			this.drawText(el, next);
		};
	}

	private showReply(chunk: string): void {
		this.endWait();
		this.thinking?.finish();
		this.thinking = null;
		// Some models start with empty lines.
		if (!this.reply && !chunk.trim()) return;
		this.reply ??= new StreamedText(this.addMessage('assistant'), () => this.scrollDown(), (el, text) => this.drawReply(el, text));
		this.reply.add(chunk);
	}

	private drawReply(el: HTMLElement, text: string): void {
		el.empty();
		for (const { kind, depth, marker, parts } of parseReply(text)) {
			const line = el.createDiv({ cls: `butler-line-${kind}` });
			if (kind === 'item') {
				line.setCssProps({ '--butler-depth': String(depth) });
				line.createSpan({ cls: 'butler-marker', text: marker });
			}
			const content = kind === 'item' ? line.createSpan() : line;
			for (const part of parts) this.drawPart(content, part);
		}
	}

	private drawPart(parent: HTMLElement, { kind, text }: Part): void {
		if (kind === 'text') this.appendLinked(parent, text);
		else if (kind !== 'note') {
			const el = parent.createEl(({ bold: 'strong', italic: 'em', code: 'code' } as const)[kind]);
			const target = wholeTarget(text, this.lookup);
			if (target) this.addLink(el, text, target);
			else if (kind === 'code') el.setText(text);
			else this.appendLinked(el, text);
		}
		else {
			const [target = '', name] = text.split('|');
			const link = parent.createEl('a', { cls: 'internal-link', text: name || target, href: '#' });
			link.addEventListener('click', (event) => {
				event.preventDefault();
				// Opening a link to a missing note would create it.
				if (this.app.metadataCache.getFirstLinkpathDest(target.split('#')[0] ?? '', '')) void this.app.workspace.openLinkText(target, '');
				else new Notice(`There is no note called ${target}.`);
			});
		}
	}

	// Links to what is in the vault

	private readonly lookup: Lookup = {
		path: (path) => {
			const { vault, metadataCache } = this.app;
			const file = vault.getAbstractFileByPath(path) ?? vault.getAbstractFileByPath(`${path}.md`);
			if (file instanceof TFolder) return file.isRoot() ? null : { kind: 'folder', to: file.path };
			// Models often leave out the folder.
			const note = file ?? (path.includes('/') ? null : metadataCache.getFirstLinkpathDest(path, ''));
			return note ? { kind: 'note', to: note.path } : null;
		},
		name: (name) => {
			const note = this.app.metadataCache.getFirstLinkpathDest(name, '');
			return note ? { kind: 'note', to: note.path } : null;
		},
		tag: (tag) => (this.knownTags().has(tag.toLowerCase()) ? { kind: 'tag', to: tag } : null),
	};

	/** All tags in the vault, with the parents of nested ones. Kept briefly, because a reply is drawn many times. */
	private knownTags(): Set<string> {
		if (Date.now() - this.tagsAt < TAGS_MS) return this.tags;
		this.tags = new Set();
		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			for (const tag of (cache && getAllTags(cache)) ?? []) {
				const parts = tag.toLowerCase().split('/');
				parts.forEach((_, i) => this.tags.add(parts.slice(0, i + 1).join('/')));
			}
		}
		this.tagsAt = Date.now();
		return this.tags;
	}

	private drawText(el: HTMLElement, text: string): void {
		el.empty();
		this.appendLinked(el, text);
	}

	private appendLinked(parent: HTMLElement, text: string): void {
		for (const { text: part, target } of findLinks(text, this.lookup)) {
			if (target) this.addLink(parent, part, target);
			else parent.appendText(part);
		}
	}

	private addLink(parent: HTMLElement, text: string, target: Target): void {
		const what = { note: 'Open this note', folder: 'Show this folder in the file explorer', tag: 'Search for this tag' }[target.kind];
		const link = parent.createEl('a', { cls: target.kind === 'tag' ? 'butler-tag-link' : 'internal-link', text, href: '#', attr: { 'aria-label': what } });
		link.addEventListener('click', (event) => {
			// In a card's title, a click would also fold the card.
			event.preventDefault();
			event.stopPropagation();
			this.openTarget(target, event);
		});
	}

	private openTarget({ kind, to }: Target, event: MouseEvent): void {
		const { vault, workspace } = this.app;
		if (kind === 'tag') {
			const search = this.corePlugin('global-search');
			if (search?.openGlobalSearch) search.openGlobalSearch(`tag:${to}`);
			else new Notice('Turn on the core plugin Search to look for tags.');
			return;
		}
		const file = vault.getAbstractFileByPath(to);
		if (!file) new Notice(`${to} is no longer there.`);
		else if (file instanceof TFile) void workspace.getLeaf(Keymap.isModEvent(event)).openFile(file);
		else {
			const explorer = this.corePlugin('file-explorer');
			if (explorer?.revealInFolder) explorer.revealInFolder(file);
			else new Notice('Turn on the core plugin Files to show folders.');
		}
	}

	/** Obsidian has no public way to show a folder or start a search, so this checks that it is there. */
	private corePlugin(id: string): { revealInFolder?(file: unknown): void; openGlobalSearch?(query: string): void } | null {
		const { internalPlugins } = this.app as unknown as { internalPlugins?: { getEnabledPluginById?(id: string): object | null } };
		return internalPlugins?.getEnabledPluginById?.(id) ?? null;
	}

	private showThinking(chunk: string): void {
		this.endWait();
		if (!this.thinking) {
			const details = this.addMessage('activity').createEl('details');
			details.createEl('summary', { text: 'Thinking' });
			this.thinking = new StreamedText(details.createDiv({ cls: 'butler-thinking' }), () => this.scrollDown());
		}
		this.thinking.add(chunk);
	}

	/** The whole reply can be shorter than what was shown, if reasoning was taken out of it. */
	private finishReply(whole?: string): void {
		if (this.reply) {
			this.reply.finish();
			if (whole !== undefined) this.reply.replace(whole);
			const { el, text } = this.reply;
			// Nothing is left of a tool call that was written as text.
			if (text.trim()) {
				this.items.push({ kind: 'assistant', text });
				this.lastReply = { el, text };
			} else el.remove();
		}
		this.thinking?.finish();
		this.reply = null;
		this.thinking = null;
	}

	/** Shows a sign of life, and says so when an answer takes unusually long. */
	private beginWait(name: string): void {
		this.endWait();
		this.waitEl = this.addMessage('activity');
		this.waitEl.addClass('butler-waiting');
		this.waitEl.setText(`Waiting for ${name}…`);
		this.scrollDown();
		this.waitTimer = window.setTimeout(() => {
			this.waitEl?.setText(`Still waiting for ${name}. It may be loading, writing a long change, or out of quota. You can press stop.`);
		}, PATIENCE_MS);
	}

	private endWait(): void {
		window.clearTimeout(this.waitTimer);
		this.waitEl?.remove();
		this.waitEl = null;
	}

	/** Follows new text unless the user has scrolled up to read. */
	private scrollDown(force = false): void {
		const el = this.messagesEl;
		const last = el.lastElementChild;
		const added = last instanceof HTMLElement ? last.offsetHeight : 0;
		if (force || el.scrollHeight - el.scrollTop - el.clientHeight < added + 80) el.scrollTop = el.scrollHeight;
	}
}

/** Adds text to the page about ten times a second, however fast it arrives. */
class StreamedText {
	text = '';
	private pending = '';
	private timer = 0;

	constructor(
		readonly el: HTMLElement,
		private readonly onDraw: () => void,
		private readonly format?: (el: HTMLElement, text: string) => void,
	) {}

	add(chunk: string): void {
		this.pending += chunk;
		if (!this.timer) this.timer = window.setTimeout(() => this.draw(), REDRAW_MS);
	}

	private draw(): void {
		this.timer = 0;
		if (!this.pending) return;
		this.text += this.pending;
		if (this.format) this.format(this.el, this.text);
		else this.el.appendText(this.pending);
		this.pending = '';
		this.onDraw();
	}

	finish(): void {
		window.clearTimeout(this.timer);
		this.draw();
	}

	replace(text: string): void {
		if (text.trim() === this.text.trim()) return;
		this.text = text;
		this.format?.(this.el, text);
		this.onDraw();
	}
}

/** Chat-only models may reject messages about tools. */
function withoutTools(messages: ChatMessage[]): ChatMessage[] {
	return messages
		.filter((m) => m.role !== 'tool' && !(m.role === 'assistant' && !m.content.trim()))
		.map(({ role, content }) => ({ role, content }));
}

function addDiff(parent: HTMLElement, lines: DiffLine[]): void {
	if (!lines.length) return;
	const pre = parent.createDiv({ cls: 'butler-diff' });
	for (const line of lines.slice(0, MAX_CARD_LINES)) {
		const sign = { same: ' ', removed: '−', added: '+', gap: '⋯' }[line.kind];
		pre.createDiv({ cls: `butler-diff-${line.kind}`, text: `${sign} ${line.text}` });
	}
	const hidden = lines.length - MAX_CARD_LINES;
	if (hidden <= 0) return;
	const more = parent.createEl('button', { text: `Show ${hidden} more lines` });
	more.addEventListener('click', () => {
		more.remove();
		for (const line of lines.slice(MAX_CARD_LINES)) {
			const sign = { same: ' ', removed: '−', added: '+', gap: '⋯' }[line.kind];
			pre.createDiv({ cls: `butler-diff-${line.kind}`, text: `${sign} ${line.text}` });
		}
	});
}

class PickModal<T> extends FuzzySuggestModal<T> {
	constructor(
		app: App,
		placeholder: string,
		private readonly items: T[],
		private readonly label: (item: T) => string,
		private readonly onPick: (item: T) => void,
		private readonly note?: (item: T) => string,
	) {
		super(app);
		this.setPlaceholder(placeholder);
	}

	getItems(): T[] {
		return this.items;
	}

	/** The note is part of the text, so that typing “ollama” or “agent” finds its entries. */
	getItemText(item: T): string {
		return this.note ? `${this.label(item)} ${this.note(item)}` : this.label(item);
	}

	renderSuggestion({ item }: FuzzyMatch<T>, el: HTMLElement): void {
		el.createDiv({ text: this.label(item) });
		const note = this.note?.(item);
		if (note) el.createEl('small', { cls: 'butler-choice-note', text: note });
	}

	onChooseItem(item: T): void {
		this.onPick(item);
	}
}

function confirmUndo(app: App, preview: UndoPreview): Promise<boolean> {
	return new Promise((resolve) => {
		let confirmed = false;
		const modal = new Modal(app);
		modal.setTitle('Undo these changes?');
		if (preview.conflicts.length) {
			modal.contentEl.createEl('p', { text: 'These files changed afterwards. Undoing replaces their current text:' });
			modal.contentEl.createEl('ul', {}, (ul) => preview.conflicts.forEach((file) => ul.createEl('li', { text: file })));
		}
		if (preview.external) {
			modal.contentEl.createEl('p', {
				text: 'These files changed while the agent was working. If you edited one of them at the same time, your edits are undone too:',
			});
			modal.contentEl.createEl('ul', {}, (ul) => preview.paths.forEach((file) => ul.createEl('li', { text: file })));
		}
		new Setting(modal.contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => modal.close()))
			.addButton((button) => {
				button.setButtonText('Undo').onClick(() => {
					confirmed = true;
					modal.close();
				});
				button.buttonEl.addClass('mod-warning');
			});
		modal.onClose = () => resolve(confirmed);
		modal.open();
	});
}
