import { expect, it } from 'vitest';
import { Embedder, forSearch, MeaningIndex, searchModel, splitNote, wantedTopic } from '../src/meaning';

/** Counts a few words, so that texts about the same thing are alike. */
const WORDS = ['cat', 'dog', 'money', 'budget', 'sea', 'boat'];
const fake = (calls: string[][] = []): Embedder => ({
	model: 'fake',
	embed: async (texts) => (calls.push(texts), texts.map((t) => WORDS.map((w) => t.toLowerCase().split(w).length - 1 + 0.01))),
});
const signal = new AbortController().signal;
const texts: Record<string, string> = {
	'Pets.md': '# Pets\nThe cat and the dog play all day long in the garden.',
	'Vet.md': 'Take the cat and the dog to the vet on Monday morning.',
	'Plan.md': 'The budget says how much money there is for this year.',
	'Trip.md': 'We take the boat out on the sea when the weather is good.',
};
const notes = (mtime = 1) => Object.keys(texts).map((path) => ({ path, mtime }));
const read = async (path: string) => texts[path] ?? null;

it('splits at headings without losing text, and knows where each part starts', () => {
	const text = `---\ntags: x\n---\n# One\n${'First words. '.repeat(30)}\n\n# Two\n${'Second words. '.repeat(200)}`;
	const parts = splitNote(text);
	expect(parts.length).toBeGreaterThan(3);
	for (const part of parts) expect(text.slice(part.at).trimStart().startsWith(part.text.slice(0, 40))).toBe(true);
	expect(parts.map((p) => p.text).join(' ').match(/Second/g)).toHaveLength(200);
	expect(parts[0]!.text).not.toContain('tags: x');
	expect(splitNote('hi')).toEqual([]);
});

it('finds notes by topic, updates only what changed, and survives a restart', async () => {
	let file: string | null = null;
	const store = { read: async () => file, write: async (t: string) => void (file = t) };
	const index = new MeaningIndex(store);
	const calls: string[][] = [];
	await index.update(notes(), read, fake(calls), signal);
	expect(calls).toHaveLength(4);
	expect((await index.search('money and budget', fake(), signal))[0]!.path).toBe('Plan.md');
	expect(index.related('Pets.md')[0]!.path).toBe('Vet.md');
	expect(index.related('Pets.md').map((h) => h.path)).not.toContain('Pets.md');

	const again = new MeaningIndex(store);
	calls.length = 0;
	await again.update(notes().map((n) => (n.path === 'Trip.md' ? { ...n, mtime: 2 } : n)).filter((n) => n.path !== 'Vet.md'), read, fake(calls), signal);
	expect(calls).toHaveLength(1);
	expect(again.size).toBe(3);
	expect(again.related('Pets.md').map((h) => h.path)).not.toContain('Vet.md');
	await again.update(notes(), read, { ...fake(calls), model: 'other' }, signal);
	expect(calls).toHaveLength(5);
});

it('keeps what is done when it is stopped', async () => {
	let file: string | null = null;
	const index = new MeaningIndex({ read: async () => file, write: async (t) => void (file = t) });
	const stop = new AbortController();
	await index.update(notes(), read, fake(), stop.signal, (done) => done === 2 && stop.abort());
	expect(index.size).toBe(3);
	expect(Object.keys((JSON.parse(file!) as { files: object }).files)).toHaveLength(3);
});

it('tells search models what a text is for', () => {
	expect(forSearch('nomic-embed-text:latest', 'x', 'question')).toBe('search_query: x');
	expect(forSearch('all-minilm', 'x', 'note')).toBe('x');
});

it('takes the topic from a plain request to find notes', () => {
	expect(wantedTopic('Find my notes about saving money.')).toBe('saving money');
	expect(wantedTopic('find notes about cats and delete them')).toBeNull();
	expect(wantedTopic('Summarize my notes about cats')).toBeNull();
	expect(searchModel(['all-minilm:latest', 'nomic-embed-text:latest'])).toBe('nomic-embed-text:latest');
	expect(searchModel([])).toBeNull();
});
