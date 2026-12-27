import * as os from 'os';
import * as path from 'path';
import { App, FuzzyMatch, FuzzySuggestModal, FileView, getAllTags, ItemView, Keymap, MarkdownView, Menu, Modal, moment, Notice, setIcon, Setting, TFile, TFolder, WorkspaceLeaf } from 'obsidian';
import { AcpAgent, AgentOption, AgentToolCall, PermissionOption } from './acp';
import { AFTER_REJECTION, runAgent, StopReason } from './agent';
import { Chat, ChatItem, chatTitle } from './chats';
import { addedChars, agentPreamble, buildRequest, NAMED_NOTE_CHARS, namedNotes, OpenNote, SHORT_NOTE_CHARS, systemPrompt } from './context';
import { diffLines, DiffLine } from './diff';
import { parseReply, Part } from './format';
import { findLinks, Lookup, Target, wholeTarget } from './links';
import type ButlerPlugin from './main';
import { isImage, isPdf, isTextFile } from './paths';
import { toList, wantsGroups, wantsList } from './lists';
import { findOllama, installedModels, startOllama } from './local';
import { OllamaServer } from './ollama';
import { AGENT_PRESETS, bestLocal, contextFor, firstModel, installText, tooLarge, withLocalModels } from './providers';
import { isOurNote, listEligibleFiles, rememberNote, scanProject } from './scan';
import { Embedder, Hit, searchModel, wantedTopic } from './meaning';
import { ConfiguredAgent, enabledAgents, Selection } from './settings';
import { cardIcon, fileSize, shortCount, toStep } from './steps';
import { compareSnapshots, Snapshot, takeSnapshot } from './snapshot';
import { fixTables, wantsTables } from './tables';
import { OpenText, Project, Proposal, Tools } from './tools';
import { ChatMessage, ChatRequest, errorText, ModelInfo, ModelServer, ServerOfflineError, ToolsUnsupportedError, Usage } from './types';
import { UndoPreview } from './undo';

export const VIEW_TYPE = 'butler-chat';

const REDRAW_MS = 100;
const PATIENCE_MS = 30000;
const MAX_CARD_LINES = 400;
const MAX_ADDED_NOTES = 10;
const TAGS_MS = 5000;
const MAX_RECENT = 3;
const MAX_IMAGES = 4;
const MAX_IMAGE_SIDE = 1280;
/** Small, and good enough on any computer. */
const SEARCH_MODEL = 'nomic-embed-text';
const SNIPPET_CHARS = 140;
/** A panel that opens again soon goes on with the last chat. Later it starts a new one. */
const RESUME_MS = 12 * 60 * 60 * 1000;

const STOP_MESSAGES: Partial<Record<StopReason, string>> = {
	stopped: 'Stopped.',
	'too-long': 'The reply hit the length limit and was cut off. Nothing from it was run. Start a new chat or raise the context length in the settings.',
	'too-many-rounds': 'Stopped after 15 rounds. Send “continue” to go on.',
	'repeated-failure': 'Stopped because the same step failed twice.',
	rejected: 'Left as it was. Say what you would like instead.',
	'only-promised': 'Nothing was changed. The model did not do this, even when asked again. A larger model is more likely to manage it.',
};

const CARD_LABELS: Record<Proposal['kind'], string> = {
	create: 'New note',
	folder: 'New folder',
	edit: 'Edit',
	move: 'Move',
	delete: 'Delete',
};

const PERMISSION_LABELS: Record<string, string> = {
	read: 'Read',
	edit: 'Edit',
	delete: 'Delete',
	move: 'Move',
	search: 'Search',
	fetch: 'Open a web page',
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
	group: string;
	icon: string;
	current: boolean;
	rank: number;
	/** What to know before choosing it. */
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
	private pickerIconEl!: HTMLElement;
	private chatTitleEl!: HTMLElement;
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
	/** Pictures the user added to the next message. */
	private images: { name: string; data: string }[] = [];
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
	/** Tokens and time of the last request. */
	private usage: (Usage & { seconds: number }) | null = null;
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
	private thinkingHead: { el: HTMLElement; started: number } | null = null;
	private waitTimer = 0;
	private modelPicker: ModelModal | null = null;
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
		this.chatTitleEl = header.createDiv({ cls: 'butler-title', text: 'New chat' });
		this.undoEl = this.iconButton(header, 'undo-2', 'Undo last changes', () => void this.undo());
		this.iconButton(header, 'square-pen', 'New chat', () => this.newChat());
		const more = this.iconButton(header, 'more-horizontal', 'More', () => this.showMenu(more));

		this.messagesEl = contentEl.createDiv({ cls: 'butler-messages', attr: { role: 'log' } });

		const footer = contentEl.createDiv({ cls: 'butler-footer' });
		const box = footer.createDiv({ cls: 'butler-box' });
		this.contextEl = box.createDiv({ cls: 'butler-context' });
		this.inputEl = box.createEl('textarea', { attr: { rows: '1', placeholder: 'Ask Butler, or type / for prompts' } });
		this.registerDomEvent(this.inputEl, 'input', (event) => {
			this.fitInput();
			const before = this.inputEl.value.slice(0, this.inputEl.selectionStart);
			if ((event as InputEvent).data === '@' && /(^|\s)@$/.test(before)) this.pickNote(true);
			if ((event as InputEvent).data === '/' && this.inputEl.value === '/') this.pickPrompt(false);
		});
		this.registerDomEvent(this.inputEl, 'paste', (event) => {
			const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'));
			if (!files.length) return;
			event.preventDefault();
			for (const file of files) void this.addImage(file, file.name);
		});
		this.registerDomEvent(box, 'dragover', (event) => event.preventDefault());
		this.registerDomEvent(box, 'drop', (event) => {
			event.preventDefault();
			void this.addDropped(event);
		});
		this.registerDomEvent(this.inputEl, 'keydown', (event) => {
			// While an input method is composing, Enter picks a word.
			if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
			event.preventDefault();
			if (!this.stop) void this.send();
		});
		const row = box.createDiv({ cls: 'butler-footer-row' });
		this.pickerEl = row.createEl('button', { cls: 'butler-picker', attr: { 'aria-label': 'Choose a model or agent' } });
		this.pickerIconEl = this.pickerEl.createSpan({ cls: 'butler-picker-icon' });
		this.pickerTextEl = this.pickerEl.createSpan({ cls: 'butler-picker-text', text: 'Looking for models…' });
		setIcon(this.pickerEl.createSpan({ cls: 'butler-picker-icon' }), 'chevron-down');
		this.registerDomEvent(this.pickerEl, 'click', () => this.pickModel());
		this.iconButton(row, 'at-sign', 'Add a note, PDF or picture', () => this.pickNote(false));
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
			const { setting } = this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } };
			this.startRow(start, 'hard-drive', 'On this computer', 'Install Ollama, LM Studio or llama.cpp and get a model. Butler finds it.', () => void this.refresh());
			this.startRow(start, 'cloud', 'Online', 'Add a key for a cloud service in the settings.', () => {
				setting?.open();
				setting?.openTabById(this.plugin.manifest.id);
			});
			this.startRow(start, 'square-terminal', 'Coding agent', 'Install one, such as opencode. Butler finds it too.', () => void this.refresh());
			start.createEl('button', { cls: 'mod-cta', text: 'Look again' }).addEventListener('click', () => void this.refresh());
			return;
		}
		if (!this.selected()) {
			start.createDiv({ cls: 'butler-start-title', text: 'Choose who to work with' });
			const names = agents.length ? `No model is running, but ${agents.join(' and ')} can help.` : 'Pick a model for this chat.';
			start.createDiv({ cls: 'butler-start-text', text: names });
			start.createEl('button', { cls: 'mod-cta', text: 'Choose' }).addEventListener('click', () => this.pickModel());
			return;
		}
		start.createDiv({ cls: 'butler-start-title', text: 'What can I do for you?' });
		const open = this.openNote();
		const ideas: [string, string][] = open?.selection
			? [['wand-2', 'Rewrite the selected text to be clearer'], ['spell-check', 'Fix the spelling and grammar of the selected text'], ['align-left', 'Summarize the selected text']]
			: open && isPdf(open.path)
				? [['align-left', 'Summarize this PDF'], ['list-checks', 'List the main points of this PDF']]
				: open
				? [['align-left', 'Summarize this note'], ['list-checks', 'List the open tasks in this note'], ['tags', 'Group this note by tag']]
				: [['search', 'Find my notes about '], ['file-plus', 'Create a note called ']];
		for (const [icon, text] of ideas) {
			this.startRow(start, icon, text.endsWith(' ') ? `${text.trim()}…` : text, '', () => {
				this.inputEl.value = text;
				this.fitInput();
				this.inputEl.focus();
			});
		}
		if (open) void this.offerTables(start, start.lastElementChild as HTMLElement, open);
		const recent = this.plugin.chats.list().filter((chat) => chat.id !== this.chatId).slice(0, MAX_RECENT);
		if (!recent.length) return;
		start.createDiv({ cls: 'butler-start-heading', text: 'Earlier chats' });
		for (const chat of recent) this.startRow(start, 'message-square', chatTitle(chat), moment(chat.updated).fromNow(), () => this.openChat(chat));
	}

	/** Adds an idea that only makes sense for notes with tables drawn with lines. */
	private async offerTables(start: HTMLElement, after: HTMLElement, open: OpenNote): Promise<void> {
		const { tables } = fixTables(open.selection || ((await this.plugin.vault.read(open.path)) ?? ''));
		if (!tables || !start.isConnected) return;
		this.startRow(start, 'table', `Turn ${tables === 1 ? 'the drawn table' : `${tables} drawn tables`} into real ones`, 'Done by Butler itself, at once', () => void this.fixTables());
		after.after(start.lastElementChild!);
	}

	private startRow(parent: HTMLElement, icon: string, text: string, note: string, action: () => void): void {
		const row = parent.createEl('button', { cls: 'butler-start-row' });
		setIcon(row.createSpan({ cls: 'butler-row-icon' }), icon);
		const words = row.createSpan({ cls: 'butler-row-words' });
		words.createSpan({ cls: 'butler-row-text', text });
		if (note) words.createSpan({ cls: 'butler-row-note', text: note });
		row.addEventListener('click', action);
	}

	private showMenu(button: HTMLElement): void {
		const menu = new Menu();
		const add = (title: string, icon: string, action: () => void) => menu.addItem((item) => item.setTitle(title).setIcon(icon).onClick(action));
		add('Earlier chats', 'history', () => this.pickChat());
		menu.addSeparator();
		add('Saved prompts', 'text-cursor-input', () => this.pickPrompt(true));
		add('Find related notes', 'waypoints', () => void this.relatedNotes());
		add('Turn drawn tables into real ones', 'table', () => void this.fixTables());
		add('Turn a project into notes', 'folder-input', () => this.pickProject());
		add('Open terminal in vault folder', 'square-terminal', () => void this.plugin.openTerminal());
		menu.addSeparator();
		add('Look for models again', 'refresh-cw', () => void this.refresh());
		const { bottom, right } = button.getBoundingClientRect();
		menu.showAtPosition({ x: right, y: bottom, left: true }, button.doc);
	}

	private showTitle(): void {
		const first = this.items.some((item) => item.kind === 'user');
		this.chatTitleEl.setText(first ? chatTitle({ id: '', updated: 0, items: this.items, history: [] }) : 'New chat');
	}

	// What goes along with a message

	/** The note in the main area, with the text selected in it. Null when it should not be sent. */
	private openNote(): OpenNote | null {
		const open = this.plugin.settings.sendOpenNote ? this.editorNote() : null;
		return open && open.path !== this.leftOut ? open : null;
	}

	private editorNote(): OpenNote | null {
		const { workspace } = this.app;
		const view = workspace.getMostRecentLeaf(workspace.rootSplit)?.view;
		const file = view instanceof FileView ? view.file : null;
		if (!file || !(isTextFile(file.path) || isPdf(file.path))) return null;
		const editor = view instanceof MarkdownView && view.getMode() === 'source' ? view.editor : null;
		const selection = editor?.getSelection() ?? '';
		return { path: file.path, selection: selection.trim() ? selection : '', at: editor ? editor.posToOffset(editor.getCursor('from')) : 0 };
	}

	/** Shows what goes along with the next message. */
	private showContext(): void {
		const open = this.openNote();
		const words = open?.selection ? open.selection.trim().split(/\s+/).length : 0;
		const selected = words ? `, ${words} ${words === 1 ? 'word' : 'words'} selected` : '';
		const chips: { path: string; text: string; icon: string; data?: string; remove: () => void }[] = [
			...(open ? [{ path: open.path, text: `${baseName(open.path)}${selected}`, icon: words ? 'text-select' : 'file-text', remove: () => (this.leftOut = open.path) }] : []),
			...this.added.map((path) => ({ path, text: baseName(path), icon: 'at-sign', remove: () => void this.added.remove(path) })),
			...this.images.map((image) => ({ path: image.name, text: image.name, icon: 'image', data: image.data, remove: () => void this.images.remove(image) })),
		];
		const state = JSON.stringify(chips.map(({ data, ...chip }) => ({ ...chip, data: data?.length })));
		if (this.contextEl.dataset.state === state) return;
		this.contextEl.dataset.state = state;
		this.contextEl.empty();
		for (const { path, text, icon, data, remove } of chips) {
			const chip = this.contextEl.createDiv({ cls: 'butler-chip', attr: { title: path } });
			if (data) chip.createEl('img', { attr: { src: `data:image/jpeg;base64,${data}`, alt: '' } });
			else setIcon(chip.createSpan({ cls: 'butler-chip-icon' }), icon);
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
			.filter((file) => (isTextFile(file.path) || isPdf(file.path) || isImage(file.path)) && !this.added.includes(file.path))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
		new PickModal(this.app, 'Add a note, PDF or picture', files, (f) => baseName(f.path), (file) => {
			if (typed) {
				const { value } = this.inputEl;
				if (value[caret - 1] === '@') this.inputEl.value = value.slice(0, caret - 1) + value.slice(caret);
				this.fitInput();
			}
			void this.addFile(file);
			this.inputEl.focus();
		}, (f) => (f.parent && !f.parent.isRoot() ? f.parent.path : '')).open();
	}

	private async addFile(file: TFile): Promise<void> {
		if (isImage(file.path)) await this.addImage(new Blob([await this.app.vault.readBinary(file)]), file.name);
		else if (!this.added.includes(file.path) && this.added.length < MAX_ADDED_NOTES) this.added.push(file.path);
		this.showContext();
	}

	/** Makes a picture small enough for a model, and a JPEG, which all of them read. */
	private async addImage(source: Blob, name: string): Promise<void> {
		if (this.images.length >= MAX_IMAGES) {
			new Notice(`You can add up to ${MAX_IMAGES} pictures to a message.`);
			return;
		}
		try {
			const picture = await createImageBitmap(source);
			const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(picture.width, picture.height));
			const canvas = createEl('canvas');
			canvas.width = Math.max(1, Math.round(picture.width * scale));
			canvas.height = Math.max(1, Math.round(picture.height * scale));
			const pen = canvas.getContext('2d')!;
			// A JPEG has no transparency, and black would hide dark drawings.
			pen.fillStyle = 'white';
			pen.fillRect(0, 0, canvas.width, canvas.height);
			pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
			picture.close();
			this.images.push({ name: name || 'Picture', data: canvas.toDataURL('image/jpeg', 0.85).split(',')[1]! });
			this.showContext();
		} catch {
			new Notice(`Could not read the picture ${name}.`);
		}
	}

	/** Pictures from outside, and files dragged from Obsidian's own list. */
	private async addDropped(event: DragEvent): Promise<void> {
		const pictures = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'));
		const links = (event.dataTransfer?.getData('text/plain') ?? '').split('\n').filter((line) => line.startsWith('obsidian://open?'));
		for (const picture of pictures) await this.addImage(picture, picture.name);
		for (const link of links) {
			const name = new URL(link).searchParams.get('file') ?? '';
			const file = this.app.metadataCache.getFirstLinkpathDest(name, '') ?? this.app.vault.getFileByPath(name);
			if (file && (isTextFile(file.path) || isPdf(file.path) || isImage(file.path))) await this.addFile(file);
			else new Notice(`Butler cannot read ${name}.`);
		}
		if (pictures.length || links.length) this.inputEl.focus();
	}

	/** Chooses a saved prompt, to run at once or to change first. */
	pickPrompt(run: boolean): void {
		const prompts = this.plugin.settings.prompts.filter(({ name, text }) => name && text.trim());
		new PickModal(this.app, 'Choose a saved prompt', prompts, (p) => p.name, (prompt) => {
			if (run) {
				this.runPrompt(prompt.text);
				return;
			}
			this.inputEl.value = prompt.text;
			this.fitInput();
			this.inputEl.focus();
		}, (p) => p.text).open();
	}

	runPrompt(text: string): void {
		if (this.plugin.busy) {
			new Notice('Butler is still busy.');
			return;
		}
		this.leftOut = '';
		void this.send(text);
	}

	/** Called from the editor menu. The selection is picked up by itself. */
	focusInput(): void {
		this.leftOut = '';
		this.showContext();
		this.inputEl.focus();
	}

	// Choosing a model or agent

	async refresh(quiet = false): Promise<void> {
		const run = ++this.refreshes;
		if (!this.models.length) await this.showInstalled(run);
		const detected = this.plugin.detectAgents();
		const servers = this.plugin.servers();
		const problems: string[] = [];
		const lists = await Promise.all(
			servers.map(async (server) => {
				try {
					return await server.listModels();
				} catch (error) {
					if (error instanceof ServerOfflineError && server instanceof OllamaServer) return await installedModels();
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
		if (!quiet) for (const problem of problems) this.addNotice(problem, true);

		if (!this.selected()) {
			const first = firstModel(this.models, (m) => this.server(m)?.local === true);
			if (first) this.plugin.settings.selection = { type: 'model', serverId: first.serverId, name: first.name };
		}
		this.showSelection();
		this.modelPicker?.setChoices(this.choices());
	}

	/** Reads Ollama's models from the disk first, because asking servers that are off takes seconds. */
	private async showInstalled(run: number): Promise<void> {
		const ollama = this.plugin.servers().find((server) => server instanceof OllamaServer);
		const models = ollama ? await installedModels() : [];
		if (run !== this.refreshes || !ollama || !models.length) return;
		this.servers = [ollama];
		this.models = models;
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
		const privacy = (icon: string, text: string) => {
			this.privacyEl.empty();
			if (!text) return;
			setIcon(this.privacyEl.createSpan({ cls: 'butler-privacy-icon' }), icon);
			this.privacyEl.createSpan({ text });
		};
		if (!selected) {
			setIcon(this.pickerIconEl, 'cpu');
			this.pickerTextEl.setText('Choose a model');
			privacy('', '');
		} else if ('agent' in selected) {
			setIcon(this.pickerIconEl, 'square-terminal');
			this.pickerTextEl.setText(selected.agent.name);
			privacy('globe', `${selected.agent.name} decides what it sends online.`);
		} else {
			const { model, server } = selected;
			const cloud = !server.local || /[-:]cloud$/i.test(model.name);
			setIcon(this.pickerIconEl, cloud ? 'cloud' : 'cpu');
			this.pickerTextEl.setText(`${model.name}${model.tools ? '' : ' (chat only)'}`);
			if (cloud) privacy('cloud', `Sent to ${server.name}, including notes it reads.`);
			else privacy('lock', model.asleep ? 'Stays on this computer. Starts on demand.' : 'Stays on this computer.');
		}
		const agentId = selected && 'agent' in selected ? selected.agent.id : null;
		if (this.startEl || !this.messagesEl.childElementCount) this.showStart();
		this.showAgentOptions(this.agent && this.agent.id === agentId ? this.agent.client.options : []);
	}

	private choices(): Choice[] {
		const { selection } = this.plugin.settings;
		const choices: Choice[] = [];
		const best = bestLocal(this.models.filter((m) => this.server(m)?.local));
		for (const server of this.servers) {
			for (const model of this.models.filter((m) => m.serverId === server.id)) {
				const cloud = !server.local || /[-:]cloud$/i.test(model.name);
				const notes = [];
				if (model.size !== undefined && !cloud) notes.push(fileSize(model.size));
				if (model.vision && model.chat) notes.push('Sees pictures');
				if (!model.chat) notes.push('Cannot chat');
				else if (tooLarge(model)) notes.push('Too large for the memory of this computer');
				else if (!model.tools) notes.push('Chat only, cannot use notes');
				else if (model === best) notes.push('Best fit for this computer');
				choices.push({
					label: model.name,
					group: cloud ? server.name : `${server.name}, on this computer${model.asleep ? '. Starts when you send a message' : ''}`,
					rank: !model.chat ? 3 : tooLarge(model) ? 2 : model === best ? 0 : 1,
					icon: cloud ? 'cloud' : 'cpu',
					current: selection?.type === 'model' && selection.serverId === server.id && selection.name === model.name,
					note: notes.join('. '),
					selection: { type: 'model', serverId: server.id, name: model.name },
					...(model.chat ? {} : { problem: `${model.name} cannot chat. It is made for search.` }),
				});
			}
		}
		// The best fit comes first in its group, and what cannot be used comes last.
		choices.sort((a, b) => (a.group === b.group ? a.rank - b.rank : 0));
		const group = 'Coding agents';
		const icon = 'square-terminal';
		for (const agent of this.agents()) {
			const current = selection?.type === 'agent' && selection.id === agent.id;
			choices.push({ label: agent.name, group, icon, current, rank: 0, note: '', selection: { type: 'agent', id: agent.id } });
		}
		for (const preset of AGENT_PRESETS) {
			const { id, name } = preset;
			if (this.plugin.agentStates[id] !== 'needs-connector' || this.plugin.settings.agents[id]?.enabled !== undefined) continue;
			choices.push({
				label: name,
				group,
				icon,
				current: false,
				rank: 1,
				note: 'Needs a connector. Choose it to see how.',
				selection: { type: 'agent', id },
				problem: `${name} is installed, but Butler needs a connector to talk to it. ${installText(preset)}`,
			});
		}
		return choices;
	}

	private pickModel(): void {
		if (this.stop) return;
		const modal = new ModelModal(this.app, this.choices(), (choice) => {
			if (choice.problem) this.addNotice(choice.problem);
			else void this.choose(choice.selection);
		}, () => (this.modelPicker = null));
		this.modelPicker = modal;
		modal.open();
		// Something may have been installed or started since the last look.
		void this.refresh(true);
	}

	private async choose(selection: Selection): Promise<void> {
		if (this.stop) return;
		this.plugin.settings.selection = selection;
		await this.plugin.saveSettings();
		if (this.agent && !(selection.type === 'agent' && selection.id === this.agent.id)) this.closeAgent();
		this.showSelection();
		const selected = this.selected();
		if (selected && 'model' in selected && tooLarge(selected.model)) {
			const memory = fileSize(os.totalmem());
			this.addNotice(`${selected.model.name} needs about ${fileSize(selected.model.size ?? 0)} of memory, and this computer has ${memory}. It will be very slow or fail to start. A model of up to ${fileSize(os.totalmem() * 0.3)} works better here.`);
		}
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
						if (choice.value.startsWith('ollama/')) {
							this.addNotice(`${agent.client.name} sends long instructions with every message, which is slow on a local model. For everyday questions, choose the model itself in the model list.`);
						}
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
		this.showTitle();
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

	private async send(given?: string): Promise<void> {
		const text = (given ?? this.inputEl.value).trim() || (this.images.length ? 'What is in this picture?' : '');
		if (!text || this.plugin.busy) return;
		const selected = this.selected();
		if (!selected) {
			this.addNotice('Choose a model first. If the list is empty, start your model server and press refresh.', true);
			return;
		}
		const { images } = this;
		if (images.length && !this.canSee(selected)) return;
		const open = this.openNote();
		const added = this.added;
		const drawnTables = open !== null && !isPdf(open.path) && fixTables(open.selection || ((await this.plugin.vault.read(open.path)) ?? '')).tables > 0;
		if (this.plugin.busy) return;
		const label = [...(open ? [open.selection ? `${baseName(open.path)} (selected text)` : baseName(open.path)] : []), ...added.map(baseName), ...images.map(({ name }) => name)].join(', ');
		if (given === undefined) this.inputEl.value = '';
		this.fitInput();
		this.added = [];
		this.images = [];
		this.showContext();
		this.lastReply = null;
		this.usage = null;
		this.addUserMessage(text, label);
		this.items.push({ kind: 'user', text, ...(label ? { label } : {}) });
		this.showTitle();
		this.scrollDown(true);
		this.saveChat();
		const { undone } = this;
		this.undone = false;
		const request = async (context: number, withText: boolean, local: boolean, canRead: boolean): Promise<string> => {
			const selection = open?.selection ? `${open.path}\n${open.selection}` : '';
			const sameSelection = selection !== '' && selection === this.sentSelection;
			this.sentSelection = selection;
			// On this computer the note itself costs nothing, and small models often forget to read it.
			const whole = open && local && !added.includes(open.path) ? await this.noteText(open.path) : null;
			const short = whole !== null && whole.length <= SHORT_NOTE_CHARS;
			const full = open && short ? { ...open, text: whole } : open && whole !== null && !open.selection ? { ...open, textLeftOut: canRead } : open;
			this.unread = open && full?.textLeftOut ? open.path : '';
			const sent = open && short ? `${open.path}\n${whole}` : '';
			const sameText = sent !== '' && sent === this.sentText;
			if (sent) this.sentText = sent;
			const notes = await Promise.all(
				added.map(async (path) => {
					const content = withText ? await this.noteText(path) : null;
					return content === null ? { path } : { path, text: content };
				}),
			);
			// With text selected, that text is what the message is about.
			const others = local && canRead && !open?.selection ? this.plugin.vault.textFiles().map(({ path }) => path) : [];
			const named = namedNotes(text, others.filter((path) => path !== open?.path && !added.includes(path)));
			const only = named.length === 1 ? await this.plugin.vault.read(named[0]!) : null;
			// The message is about that note, so there is no need to say that the open one was not read.
			if (named.length) this.unread = '';
			const namedText = only !== null && only.length <= NAMED_NOTE_CHARS ? only : undefined;
			return buildRequest({ text, today: this.plugin.today(), open: full, sameSelection, sameText, notes, named, namedText, undone, maxChars: addedChars(context), tools: withText && canRead, drawnTables: withText && canRead && drawnTables });
		};
		await this.task(async (signal) => {
			const topic = this.plugin.settings.byMeaning && !images.length ? wantedTopic(text) : null;
			if (topic && (await this.listNotes(topic, text, signal))) return;
			if (open && !isPdf(open.path) && (await this.doItself(open, drawnTables, text, signal))) return;
			if (signal.aborted) return;
			if ('agent' in selected) await this.runCodingAgent(selected.agent, request, text, signal);
			else {
				const ready = await this.wake(selected, signal);
				if (ready) await this.runModel(ready, request, text, open && { ...open, at: open.at ?? 0, drawnTables }, signal, images.map(({ data }) => data));
			}
		});
		this.addReplyActions(this.lastReply, this.usage);
	}

	/** Starts Ollama if it is off. Returns the model with what the server says about it. */
	private async wake(selected: { model: ModelInfo; server: ModelServer }, signal: AbortSignal): Promise<{ model: ModelInfo; server: ModelServer } | null> {
		const { model, server } = selected;
		if (!(server instanceof OllamaServer)) return selected;
		if (!model.asleep && (await server.isUp())) return selected;
		this.beginWait('Starting Ollama');
		await startOllama(server.url, () => server.isUp(), signal, findOllama());
		if (signal.aborted) return null;
		await this.refresh(true);
		const now = this.selected();
		if (now && 'model' in now && !now.model.asleep) return now;
		throw new Error(`Ollama is running, but it does not list ${model.name}.`);
	}

	private tools(open: OpenText | null, signal: AbortSignal, local = false): Tools {
		return new Tools({
			vault: this.plugin.vault,
			log: this.plugin.log,
			projects: () => this.plugin.projects(),
			autoApplyNew: () => this.plugin.settings.autoApplyNew,
			open,
			local,
			...(this.plugin.settings.byMeaning ? { byMeaning: (query: string) => this.findByMeaning(query, signal, false).catch(() => []) } : {}),
			approve: (proposal) => this.askProposal(proposal, signal),
			onActivity: (message) => this.addActivity(message),
		});
	}

	private async noteText(path: string): Promise<string | null> {
		try {
			return await this.plugin.vault.text(path);
		} catch (error) {
			// Without the text, a model would make something up.
			throw new Error(`${errorText(error)} Take it out of your message to ask about something else.`);
		}
	}

	/** Says who can look at pictures if the chosen model cannot. */
	private canSee(selected: { agent: ConfiguredAgent } | { model: ModelInfo; server: ModelServer }): boolean {
		if ('model' in selected && selected.model.vision !== false) return true;
		const able = this.models.filter((m) => m.vision && m.chat && !tooLarge(m)).map((m) => m.name);
		const name = 'agent' in selected ? selected.agent.name : selected.model.name;
		this.addNotice(`${name} cannot see pictures here. ${able.length ? `Choose ${able.slice(0, 3).join(' or ')} instead.` : 'Choose a model that can, such as qwen2.5vl:3b from Ollama or a cloud model.'}`, true);
		return false;
	}

	// Finding notes by meaning

	/** The model that turns text into numbers. Null if there is none, or if Ollama is off and should stay so. */
	private async embedder(signal: AbortSignal, start: boolean): Promise<Embedder | null> {
		const server = this.plugin.servers().find((s) => s instanceof OllamaServer);
		if (!(server instanceof OllamaServer)) return null;
		if (!(await server.isUp())) {
			if (!start) return null;
			this.beginWait('Starting Ollama', true);
			await startOllama(server.url, () => server.isUp(), signal, findOllama());
			this.endWait();
		}
		const model = searchModel((await server.listModels()).filter((m) => !m.chat).map((m) => m.name));
		return model ? { model, embed: (texts, stop) => server.embed(model, texts, stop) } : null;
	}

	/** Reads notes that are new or changed, and shows progress if there are many. */
	private async updateIndex(embedder: Embedder, signal: AbortSignal): Promise<void> {
		const { meaning, vault } = this.plugin;
		let show: ((text: string) => void) | null = null;
		await meaning.update(vault.notes(), (path) => vault.read(path).catch(() => null), embedder, signal, (done, total) => {
			if (total < 5) return;
			const text = done < total ? `Read ${done} of ${total} notes for the index` : `Read ${total} notes for the index`;
			if (show) show(text);
			else show = this.addActivity(text);
		});
	}

	/** Turns the index on, after asking. Returns what makes it work, or null if the user does not want it. */
	private async prepareMeaning(signal: AbortSignal): Promise<Embedder | null> {
		const { settings } = this.plugin;
		let embedder = await this.embedder(signal, true);
		if (signal.aborted) return null;
		if (!settings.byMeaning || !embedder) {
			const { body, actions, finish } = this.addCard('Find by meaning', '');
			const notes = this.plugin.vault.notes().length;
			body.createDiv({
				cls: 'butler-card-note',
				text: `Finds notes about a topic even if they use other words. For that, ${embedder ? embedder.model : `the model ${SEARCH_MODEL}`} reads your ${notes} notes once, on this computer. That can take some minutes. Later only changed notes are read.${embedder ? '' : ` Ollama downloads the model first (274 MB).`}`,
			});
			const go = await this.answer(actions, [
				{ text: 'Not now', value: false, cls: '', result: 'Not now', good: false },
				{ text: embedder ? 'Read my notes' : 'Download and read my notes', value: true, cls: 'mod-cta', result: 'Turned on', good: true },
			], signal, finish);
			if (!go) {
				settings.byMeaning = false;
				await this.plugin.saveSettings();
				return null;
			}
			if (!embedder) {
				const server = this.plugin.servers().find((s) => s instanceof OllamaServer) as OllamaServer;
				const progress = this.addActivity(`Downloading ${SEARCH_MODEL}`);
				await server.pull(SEARCH_MODEL, signal, (share) => progress(`Downloading ${SEARCH_MODEL}, ${Math.round(share * 100)}%`));
				progress(`Downloaded ${SEARCH_MODEL}`);
				embedder = await this.embedder(signal, true);
				if (!embedder) throw new Error(`Ollama does not list ${SEARCH_MODEL} after the download.`);
			}
			settings.byMeaning = true;
			await this.plugin.saveSettings();
		}
		await this.updateIndex(embedder, signal);
		if (signal.aborted) {
			this.addNotice('Stopped. Butler goes on from here next time.');
			return null;
		}
		return embedder;
	}

	/** Called when the setting is turned on. */
	async startMeaning(): Promise<void> {
		await this.task(async (signal) => {
			this.clearStart();
			if (await this.prepareMeaning(signal)) this.addNotice(`Butler can now find your notes by meaning. Try “Find my notes about …”, or “Find related notes” in the menu.`);
		});
	}

	private async withSnippets(hits: Hit[]): Promise<{ path: string; text: string }[]> {
		return Promise.all(
			hits.map(async ({ path, at }) => {
				const part = ((await this.plugin.vault.read(path)) ?? '').slice(at, at + 600);
				const line = part.split(/\r?\n/).filter((l) => l.trim() && !/^#{1,6} /.test(l)).map((l) => l.replace(/^\s*(?:[-*+]|\d+\.) (?:\[.\] )?/, '')).join(' ') || part;
				const plain = line.replace(/\s+/g, ' ').trim();
				return { path, text: plain.length > SNIPPET_CHARS ? `${plain.slice(0, SNIPPET_CHARS)}…` : plain };
			}),
		);
	}

	private async findByMeaning(query: string, signal: AbortSignal, start: boolean): Promise<{ path: string; text: string }[]> {
		const embedder = await this.embedder(signal, start);
		if (!embedder) return [];
		await this.updateIndex(embedder, signal);
		return this.withSnippets(await this.plugin.meaning.search(query, embedder, signal));
	}

	private showNotes(intro: string, found: { path: string; text: string }[], request: string): void {
		const reply = `${intro}\n\n${found.map(({ path, text }) => `- ${path}: ${text}`).join('\n')}`;
		this.history.push({ role: 'user', content: request }, { role: 'assistant', content: reply });
		this.showReply(reply);
		this.finishReply();
	}

	/** Answers a plain request to find notes at once. False if nothing was found. */
	private async listNotes(topic: string, request: string, signal: AbortSignal): Promise<boolean> {
		const found = await this.findByMeaning(topic, signal, true);
		if (!found.length) return false;
		this.showNotes(`Your notes closest to “${topic}”, best first:`, found, request);
		return true;
	}

	async relatedNotes(): Promise<void> {
		const open = this.editorNote();
		if (!open || !/\.md$/i.test(open.path)) {
			new Notice('Open a note first.');
			return;
		}
		await this.task(async (signal) => {
			this.clearStart();
			if (!(await this.prepareMeaning(signal))) return;
			const found = await this.withSnippets(this.plugin.meaning.related(open.path));
			if (found.length) this.showNotes(`Notes about similar things as ${open.path}, best first:`, found, `Which notes are related to ${open.path}?`);
			else this.addNotice(`${baseName(open.path)} has too little text to compare.`);
		});
	}

	/** Needs no model, because Butler can do this itself. */
	async fixTables(): Promise<void> {
		const open = this.editorNote();
		if (!open) {
			new Notice('Open a note first.');
			return;
		}
		await this.task(async (signal) => {
			this.clearStart();
			this.plugin.log.beginRequest('Turn drawn tables into real ones');
			const { ok, rejected, text } = await this.tools({ ...open, at: open.at ?? 0, drawnTables: true }, signal).execute({ name: 'fix_tables', args: {} });
			if (!ok && !rejected) this.addNotice(text.replace(/^Error: /, ''));
		});
	}

	/** Some changes need no model, which is instant and cannot lose a word. False if there is nothing to do. */
	private async doItself(open: OpenNote, drawnTables: boolean, text: string, signal: AbortSignal): Promise<boolean> {
		const list = open.selection ? wantsList(text) : null;
		const tables = drawnTables && wantsTables(text);
		const groups = !open.selection && wantsGroups(text);
		if (!tables && !list && !groups) return false;
		this.plugin.log.beginRequest(text);
		const call = tables ? { name: 'fix_tables', args: {} } : groups ? { name: 'group_by_tag', args: { path: open.path } } : { name: 'replace_selection', args: { new_text: toList(open.selection, list!) } };
		const { ok, rejected } = await this.tools({ ...open, at: open.at ?? 0, drawnTables: tables }, signal).execute(call);
		const asked: ChatMessage = { role: 'user', content: `<context>\nOpen note: ${open.path}\n</context>\n\n${fixTables(text).text}` };
		if (rejected) {
			this.history.push(asked, { role: 'assistant', content: AFTER_REJECTION });
			this.addNotice(signal.aborted ? 'Stopped.' : STOP_MESSAGES.rejected!);
			return true;
		}
		if (!ok) return false;
		const reply = tables ? `The drawn tables in ${open.path} are proper tables now. I changed only the lines around the words.` : groups ? `The lines of ${open.path} are grouped by tag now. I moved them without changing them.` : `Done. I changed only the marks at the start of the lines in ${open.path}.`;
		this.history.push(asked, { role: 'assistant', content: reply });
		this.showReply(reply);
		this.finishReply();
		return true;
	}


	private async runModel(
		{ model, server }: { model: ModelInfo; server: ModelServer },
		request: MakeRequest,
		label: string,
		open: OpenText | null,
		signal: AbortSignal,
		images: string[] = [],
	): Promise<void> {
		this.plugin.log.beginRequest(label);
		const tools = this.tools(open, signal, server.local);
		const { think, numCtx } = this.plugin.settings;
		const context = contextFor(server, model, numCtx);
		const surroundings = await this.plugin.surroundings();
		this.history.push({ role: 'user', content: await request(context, true, server.local && !/[-:]cloud$/i.test(model.name), model.tools), ...(images.length ? { images } : {}) });
		const run = () =>
			runAgent({
				systemPrompt: systemPrompt(model.tools, surroundings),
				history: this.history,
				tools: model.tools ? tools.schemas() : [],
				context,
				signal,
				chat: async (messages, maxTokens, onText) => {
					this.beginWait(`${model.name} is working`, server.local);
					const started = Date.now();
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
						const result = await server.chat(options);
						const { read = 0, reused = 0, written = 0, seconds = 0 } = this.usage ?? {};
						const more = result.usage ?? { read: 0, reused: 0, written: 0 };
						this.usage = { read: read + more.read, reused: reused + more.reused, written: written + more.written, seconds: seconds + (Date.now() - started) / 1000 };
						return result;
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
		this.beginWait(`Starting ${config.name}`);
		const env = config.id === 'opencode' ? withLocalModels(config.env, this.plugin.settings.ollamaUrl, this.models) : config.env;
		const client = new AcpAgent(config.name, config.command, this.plugin.vault.root, env, {
			onText: (chunk) => this.showReply(chunk),
			onThinking: (chunk) => this.showThinking(chunk),
			onToolCall: (call) => {
				if (call.status !== 'completed' && call.status !== 'failed') return;
				this.finishReply();
				const files = this.describeFiles(call);
				const what = files && AGENT_VERBS[call.kind] ? `${AGENT_VERBS[call.kind]} ${files}` : call.title || call.kind;
				const failed = call.status === 'failed' ? ' (failed)' : '';
				if (call.command) this.addActivity(`Ran a command${failed}`, call.command);
				else this.addActivity(`${what}${failed}`);
				this.beginWait(`${config.name} is working`);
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

	/** opencode can use models of Ollama, which must be running for that. */
	private async wakeForAgent(client: AcpAgent, signal: AbortSignal): Promise<void> {
		const server = this.servers.find((s) => s instanceof OllamaServer);
		if (!(server instanceof OllamaServer) || !client.options.some((option) => option.value.startsWith('ollama/'))) return;
		await startOllama(server.url, () => server.isUp(), signal, findOllama());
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
			this.beginWait(`${config.name} is working`);
			await this.wakeForAgent(client, signal);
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
		const isCommand = call.kind === 'execute' || Boolean(call.command);
		const label = isCommand ? 'Run a command' : (PERMISSION_LABELS[call.kind] ?? 'Permission');
		const { body, actions, finish, count } = this.addCard(label, isCommand ? '' : files || call.title);
		if (isCommand) body.createEl('pre', { text: call.command ?? call.title });
		if (isCommand && files) body.createDiv({ cls: 'butler-card-note', text: `Works in ${files}` });
		// The agent wrote the title itself, so it is shown next to the facts, not instead of them.
		else if (files && !/[\\/]/.test(call.title)) body.createDiv({ cls: 'butler-card-note', text: call.title });
		for (const diff of call.diffs) {
			const lines = diffLines(diff.before, diff.after);
			addDiff(body, lines);
			count(lines);
		}
		return this.answer(
			actions,
			options.map((option) => ({
				text: option.name,
				value: option.optionId,
				cls: option.kind === 'allow_once' ? 'mod-cta' : '',
				result: option.name,
				good: !option.kind.startsWith('reject'),
			})),
			this.stop?.signal,
			finish,
		);
	}

	// Cards

	private addCard(label: string, title: string): { body: HTMLElement; actions: HTMLElement; finish: (result: string, good: boolean) => void; count: (lines: DiffLine[]) => void } {
		this.clearStart();
		const card = this.messagesEl.createEl('details', { cls: 'butler-card', attr: { open: '' } });
		const head = card.createEl('summary', { cls: 'butler-card-head' });
		const { heading, counts } = this.drawCardHead(head, label, title);
		const body = card.createDiv({ cls: 'butler-card-body' });
		const actions = card.createDiv({ cls: 'butler-card-actions' });
		const total = { added: 0, removed: 0 };
		return {
			body,
			actions,
			// An answered card folds to one line. A click opens it again.
			finish: (result, good) => {
				actions.remove();
				this.items.push({ kind: 'card', text: title, label, result, good });
				this.drawResult(heading, result, good);
				card.open = false;
				card.addClass('is-answered');
			},
			count: (lines) => {
				for (const { kind } of lines) if (kind === 'added' || kind === 'removed') total[kind]++;
				counts.empty();
				if (total.added) counts.createSpan({ cls: 'butler-count-added', text: `+${total.added}` });
				if (total.removed) counts.createSpan({ cls: 'butler-count-removed', text: `−${total.removed}` });
			},
		};
	}

	private drawCardHead(head: HTMLElement, label: string, title: string): { heading: HTMLElement; counts: HTMLElement } {
		setIcon(head.createSpan({ cls: 'butler-card-icon' }), cardIcon(label));
		const heading = head.createDiv({ cls: 'butler-card-heading' });
		heading.createSpan({ cls: 'butler-card-label', text: label });
		const titleEl = heading.createSpan({ cls: 'butler-card-title' });
		this.drawText(titleEl, title);
		this.lastTitle = { el: titleEl, text: title };
		const counts = head.createSpan({ cls: 'butler-card-counts' });
		return { heading: head, counts };
	}

	private drawResult(head: HTMLElement, result: string, good: boolean): void {
		const el = head.createSpan({ cls: `butler-card-result ${good ? 'is-good' : 'is-bad'}` });
		setIcon(el.createSpan(), good ? 'check' : 'x');
		el.createSpan({ text: result });
	}

	/** Waits for a click. Resolves with null when the request is stopped. */
	private answer<T>(
		actions: HTMLElement,
		buttons: { text: string; value: T; cls: string; result: string; good: boolean }[],
		signal: AbortSignal | undefined,
		finish: (result: string, good: boolean) => void,
	): Promise<T | null> {
		return new Promise((resolve) => {
			const done = (value: T | null, result: string, good: boolean) => {
				signal?.removeEventListener('abort', onAbort);
				finish(result, good);
				resolve(value);
			};
			const onAbort = () => done(null, 'Stopped', false);
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener('abort', onAbort, { once: true });
			for (const { text, value, cls, result, good } of buttons) {
				const button = actions.createEl('button', { text, cls });
				button.addEventListener('click', () => done(value, result, good), { once: true });
			}
			this.scrollDown(true);
		});
	}

	private async askProposal(proposal: Proposal, signal: AbortSignal): Promise<boolean> {
		this.finishReply();
		const { body, actions, finish, count } = this.addCard(CARD_LABELS[proposal.kind], proposal.title);
		if (proposal.note) body.createDiv({ cls: 'butler-card-note', text: proposal.note });
		addDiff(body, proposal.lines);
		count(proposal.lines);
		if (!body.childElementCount) body.remove();
		const isDelete = proposal.kind === 'delete';
		const approved = await this.answer(
			actions,
			[
				{ text: 'Reject', value: false, cls: '', result: 'Rejected', good: false },
				{ text: isDelete ? 'Move to trash' : 'Apply', value: true, cls: isDelete ? 'mod-warning' : 'mod-cta', result: isDelete ? 'In the trash' : 'Applied', good: true },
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
		new PickModal(this.app, 'Open an earlier chat', chats, chatTitle, (chat) => this.openChat(chat), (chat) => moment(chat.updated).calendar()).open();
	}

	private openChat(chat: Chat): void {
		this.whenIdle(() => {
			if (this.plugin.isChatOpen(chat.id, this)) {
				new Notice('This chat is open in another panel.');
				return;
			}
			this.showChat(chat.id);
			this.showSelection();
		});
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
			} else if (item.kind === 'activity') this.drawStep(item);
			else this.drawText(this.addMessage(item.kind), item.text);
		});
		this.showTitle();
		this.scrollDown(true);
	}

	private addOldCard({ text, label = '', result = '', good = !/reject|deny|stop/i.test(result) }: ChatItem): void {
		const card = this.messagesEl.createDiv({ cls: 'butler-card is-answered' });
		const head = card.createDiv({ cls: 'butler-card-head' });
		// Commands were saved with the folder they ran in, under the agent's own word for them.
		if (label === 'execute') this.drawCardHead(head, 'Run a command', '');
		else this.drawCardHead(head, label, text);
		this.drawResult(head, result, good);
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
		const ready = await this.wake(selected, signal);
		if (!ready) return;
		const { model, server } = ready;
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
				{ text: 'Cancel', value: false, cls: '', result: 'Cancelled', good: false },
				{ text: 'Start', value: true, cls: 'mod-cta', result: 'Started', good: true },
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
		if (!label) return;
		const context = el.createDiv({ cls: 'butler-user-context' });
		setIcon(context.createSpan({ cls: 'butler-chip-icon' }), 'file-text');
		context.createSpan({ text: label });
	}

	/** Copy and insert, below the last reply to a message. */
	private addReplyActions(reply: { el: HTMLElement; text: string } | null, usage: (Usage & { seconds: number }) | null = null): void {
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
		if (usage?.read) {
			const reused = usage.reused ? `, ${shortCount(usage.reused)} of them reused` : '';
			row.createSpan({
				cls: 'butler-usage',
				text: `${shortCount(usage.read + usage.written)} tokens in ${Math.max(1, Math.round(usage.seconds))} s`,
				attr: { 'aria-label': `Read ${shortCount(usage.read)} tokens${reused}. Wrote ${shortCount(usage.written)}.` },
			});
		}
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
	private addActivity(text: string, detail?: string): (text: string) => void {
		const item: ChatItem = { kind: 'activity', text, ...(detail ? { detail } : {}) };
		this.items.push(item);
		const el = this.drawStep(item);
		this.scrollDown();
		return (next) => {
			item.text = next;
			this.drawText(el, next);
		};
	}

	/** Steps that follow each other share one block, which shows the latest and opens to all of them. */
	private drawStep({ text, detail }: ChatItem): HTMLElement {
		this.clearStart();
		const step = detail ? { ...toStep(text, detail), text } : toStep(text);
		const { waitEl } = this;
		let last = this.messagesEl.lastElementChild;
		if (last && last === waitEl) last = waitEl.previousElementSibling;
		let block = last instanceof HTMLElement && last.hasClass('butler-steps') ? last : null;
		if (!block) {
			block = this.messagesEl.createEl('details', { cls: 'butler-steps is-single' });
			if (waitEl) waitEl.before(block);
			const head = block.createEl('summary');
			head.createSpan({ cls: 'butler-step-icon' });
			head.createSpan({ cls: 'butler-steps-text' });
			head.createSpan({ cls: 'butler-steps-count' });
			block.createDiv({ cls: 'butler-steps-list' });
		}
		const [head, list] = [block.children[0] as HTMLElement, block.children[1] as HTMLElement];
		const row = list.createDiv({ cls: 'butler-step' });
		setIcon(row.createSpan({ cls: 'butler-step-icon' }), step.icon);
		const words = row.createDiv({ cls: 'butler-step-words' });
		const textEl = words.createDiv();
		this.drawText(textEl, step.text);
		if (step.detail) words.createEl('pre', { text: step.detail });
		const count = list.childElementCount;
		setIcon(head.children[0] as HTMLElement, step.icon);
		this.drawText(head.children[1] as HTMLElement, step.text);
		head.children[2]!.setText(count > 1 ? `${count} steps` : '');
		block.toggleClass('is-single', count === 1 && !step.detail);
		return count === 1 ? (head.children[1] as HTMLElement) : textEl;
	}

	private showReply(chunk: string): void {
		this.endWait();
		this.endThinking();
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
			this.clearStart();
			const details = this.messagesEl.createEl('details', { cls: 'butler-steps' });
			const head = details.createEl('summary');
			setIcon(head.createSpan({ cls: 'butler-step-icon' }), 'brain');
			this.thinkingHead = { el: head.createSpan({ cls: 'butler-steps-text butler-waiting', text: 'Thinking' }), started: Date.now() };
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
		this.endThinking();
		this.reply = null;
	}

	private endThinking(): void {
		this.thinking?.finish();
		this.thinking = null;
		if (!this.thinkingHead) return;
		const { el, started } = this.thinkingHead;
		el.removeClass('butler-waiting');
		el.setText(`Thought for ${Math.max(1, Math.round((Date.now() - started) / 1000))} s`);
		this.thinkingHead = null;
	}

	/** Shows a sign of life, and says so when an answer takes unusually long. */
	private beginWait(what: string, local = false): void {
		this.endWait();
		this.waitEl = this.addMessage('activity');
		this.waitEl.addClass('butler-wait');
		const dots = this.waitEl.createSpan({ cls: 'butler-dots' });
		for (let i = 0; i < 3; i++) dots.createSpan();
		const text = this.waitEl.createSpan({ text: what });
		this.scrollDown();
		const started = Date.now();
		this.waitTimer = window.setInterval(() => {
			const waited = Date.now() - started;
			if (waited < 3000) return;
			const long = waited > PATIENCE_MS ? (local ? '. Long text takes a while on this computer' : '. It may be writing a long change, or out of quota') : '';
			text.setText(`${what}, ${Math.round(waited / 1000)} s${long}`);
		}, 1000);
	}

	private endWait(): void {
		window.clearInterval(this.waitTimer);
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
		.map(({ role, content, images }) => ({ role, content, ...(images ? { images } : {}) }));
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

/** Models and agents, under a heading for where they run. */
class ModelModal extends FuzzySuggestModal<Choice> {
	private lastGroup = '';

	constructor(
		app: App,
		private choices: Choice[],
		private readonly onPick: (choice: Choice) => void,
		private readonly onEnd: () => void,
	) {
		super(app);
		this.setPlaceholder('Choose a model or agent');
		this.modalEl.addClass('butler-models');
		this.emptyStateText = 'Nothing found. Install Ollama or add a key in the Butler settings.';
	}

	/** Shows what a new look found, without losing what the user typed. */
	setChoices(choices: Choice[]): void {
		if (JSON.stringify(choices) === JSON.stringify(this.choices)) return;
		this.choices = choices;
		this.inputEl.dispatchEvent(new Event('input'));
	}

	getSuggestions(query: string): FuzzyMatch<Choice>[] {
		this.lastGroup = '';
		return super.getSuggestions(query);
	}

	getItems(): Choice[] {
		return this.choices;
	}

	/** The rest is part of the text, so that typing “ollama” or “agent” finds its entries. */
	getItemText({ label, group, note }: Choice): string {
		return `${label} ${group} ${note}`;
	}

	renderSuggestion({ item }: FuzzyMatch<Choice>, el: HTMLElement): void {
		// Matches are sorted by how well they fit, so headings only make sense without a search.
		if (!this.inputEl.value && item.group !== this.lastGroup) {
			el.addClass('has-heading');
			el.createDiv({ cls: 'butler-model-group', text: item.group });
			this.lastGroup = item.group;
		}
		const row = el.createDiv({ cls: 'butler-model' });
		row.toggleClass('is-unusable', Boolean(item.problem));
		setIcon(row.createSpan({ cls: 'butler-row-icon' }), item.icon);
		const words = row.createDiv({ cls: 'butler-row-words' });
		words.createDiv({ cls: 'butler-row-text', text: item.label });
		if (item.note) words.createDiv({ cls: 'butler-row-note', text: item.note });
		if (item.current) setIcon(row.createSpan({ cls: 'butler-row-icon' }), 'check');
	}

	onChooseItem(item: Choice): void {
		this.onPick(item);
	}

	onClose(): void {
		super.onClose();
		this.onEnd();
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
