/** How the panel words and marks what an assistant did. No Obsidian imports. */

const MAX_STEP_CHARS = 90;

export interface Step {
	icon: string;
	text: string;
	/** The whole command or text, if it does not fit on a line. */
	detail?: string;
}

const STEP_ICONS: [RegExp, string][] = [
	[/^(?:Read|Open)/, 'book-open'],
	[/^(?:Searched|Find)/, 'search'],
	[/^Looked/, 'folder-open'],
	[/^(?:Edited|Moved|Created)/, 'pencil'],
	[/^Deleted/, 'trash-2'],
	[/^Ran /, 'terminal'],
	[/^Nothing was done/, 'rotate-ccw'],
];

const CARD_ICONS: Record<string, string> = {
	'New note': 'file-plus',
	'New folder': 'folder-plus',
	Edit: 'pencil',
	Move: 'folder-input',
	Delete: 'trash-2',
	'Run a command': 'terminal',
	Project: 'folder-input',
	'Find by meaning': 'compass',
};

export const cardIcon = (label: string): string => CARD_ICONS[label] ?? 'shield-question';

/** Puts a step on one line. Agents often give a whole script as the title. */
export function toStep(title: string, command?: string): Step {
	const whole = (command ?? title).trim();
	const line = title.trim().split(/\r?\n/)[0]!.trim();
	const looksLikeCode = command !== undefined || title.trim().includes('\n') || /^[@$&(]|^[A-Z][a-z]+-[A-Z]\w+ |\s\|\s/.test(line);
	if (looksLikeCode) return { icon: 'terminal', text: 'Ran a command', detail: whole };
	const icon = STEP_ICONS.find(([start]) => start.test(line))?.[1] ?? 'dot';
	if (line.length <= MAX_STEP_CHARS) return { icon, text: line };
	return { icon, text: `${line.slice(0, MAX_STEP_CHARS)}…`, detail: whole };
}

/** 950, 1.2k, 34k */
export function shortCount(count: number): string {
	if (count < 1000) return String(count);
	return count < 9950 ? `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${Math.round(count / 1000)}k`;
}

export function fileSize(bytes: number): string {
	return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}
