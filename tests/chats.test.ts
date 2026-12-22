import { expect, it } from 'vitest';
import { Chat, ChatStore, chatTitle } from '../src/chats';

const chat = (id: string, text = id): Chat => ({ id, updated: 1, items: [{ kind: 'user', text }], history: [{ role: 'user', content: text }] });
function make(start: string | null = null) {
	const disk = { text: start };
	return { disk, store: new ChatStore({ read: async () => disk.text, write: async (t) => void (disk.text = t) }) };
}

it('saves chats and finds them again after a restart, newest first', async () => {
	const { disk, store } = make();
	await store.save(chat('a'));
	await store.save(chat('b'));
	await store.save(chat('a', 'again'));
	const { store: next } = make(disk.text);
	await next.load();
	expect(next.list().map(chatTitle)).toEqual(['again', 'b']);
	next.get('a')!.items.push({ kind: 'notice', text: 'x' });
	expect(next.get('a')!.items).toHaveLength(1);
	await next.clear();
	expect(next.list()).toEqual([]);
});

it('leaves out thinking and shortens long tool results', async () => {
	const { disk, store } = make();
	const history: Chat['history'] = [
		{ role: 'assistant', content: 'ok', thinking: 'hmm', raw: { serverId: 's', content: 1 }, toolCalls: [{ id: '1', name: 'read_note', args: {} }] },
		{ role: 'tool', content: 'z'.repeat(9000), toolCallId: '1' },
	];
	await store.save({ ...chat('a'), history });
	expect(history[1]!.content).toHaveLength(9000);
	expect(disk.text).not.toContain('hmm');
	expect(disk.text!.length).toBeLessThan(2000);
	expect(store.get('a')!.history[0]!.toolCalls).toHaveLength(1);
});

it('keeps a limited number and size of chats', async () => {
	const { store } = make();
	for (let i = 0; i < 35; i++) await store.save(chat(`c${i}`));
	expect(store.list()).toHaveLength(30);
	for (let i = 0; i < 4; i++) await store.save(chat(`big${i}`, 'x'.repeat(400_000)));
	expect(store.list().map((c) => c.id)).toEqual(['big3', 'big2']);
});

it('starts empty when the file is damaged', async () => {
	const { store } = make('{oops');
	await store.load();
	expect(store.list()).toEqual([]);
	expect(chatTitle({ ...chat('a'), items: [] })).toBe('Chat');
});
