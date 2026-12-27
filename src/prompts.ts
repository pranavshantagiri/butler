/** Saved prompts. No Obsidian imports. */

export interface SavedPrompt {
	id: string;
	name: string;
	text: string;
}

export const DEFAULT_PROMPTS: SavedPrompt[] = [
	{ id: 'summarize', name: 'Summarize', text: 'Summarize this in a few short points.' },
	{ id: 'improve', name: 'Improve the writing', text: 'Improve the writing of the selected text. Keep its meaning, language and length.' },
	{ id: 'grammar', name: 'Fix spelling and grammar', text: 'Fix the spelling and grammar of the selected text. Change nothing else.' },
	{ id: 'shorter', name: 'Make it shorter', text: 'Make the selected text about half as long. Keep the important facts.' },
	{ id: 'explain', name: 'Explain simply', text: 'Explain this in simple words, with an example.' },
	{ id: 'questions', name: 'Quiz me', text: 'Ask me five questions about this, one per line, to check that I understood it.' },
	{ id: 'checklist', name: 'Make a checklist', text: 'Make this a checklist' },
	{ id: 'tags', name: 'Suggest tags', text: 'Suggest up to five tags for this note. Only list them.' },
];
