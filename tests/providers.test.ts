import { expect, it } from 'vitest';
import { firstModel, tooLarge } from '../src/providers';
import { ModelInfo } from '../src/types';

const GB = 1e9;
const model = (name: string, size?: number, more: Partial<ModelInfo> = {}): ModelInfo => ({
	serverId: 'ollama', name, chat: true, tools: true, thinking: false, size, ...more,
});
const pick = (models: ModelInfo[]) => firstModel(models, (m) => m.serverId === 'ollama', 16 * GB)?.name;

it('starts with a local model that fits in memory', () => {
	const huge = model('huge', 18 * GB);
	const embed = model('embed', GB, { chat: false });
	const cloud = model('cloud', undefined, { serverId: 'openai' });
	expect(pick([embed, huge, cloud, model('small', 3 * GB)])).toBe('small');
	const fits = [model('a-tiny', 0.4 * GB), model('b-good', 1.4 * GB), model('c-slow', 2.5 * GB), model('d-thinks', 1.5 * GB, { alwaysThinks: true }), model('e-chat', 1.6 * GB, { tools: false })];
	expect(pick([huge, ...fits])).toBe('b-good');
	expect(pick([huge, cloud])).toBe('cloud');
	expect(pick([embed, huge])).toBe('huge');
	expect(pick([embed])).toBeUndefined();
	expect(tooLarge(cloud, GB)).toBe(false);
});
