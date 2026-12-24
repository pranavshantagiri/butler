import { expect, it } from 'vitest';
import { fileSize, shortCount, toStep } from '../src/steps';

it('puts every step on one line and keeps the rest', () => {
	expect(toStep('Read Tasks/TickTick.md')).toEqual({ icon: 'book-open', text: 'Read Tasks/TickTick.md' });
	const script = "@'\nfrom pathlib import Path\n'@ | python -";
	expect(toStep(script)).toEqual({ icon: 'terminal', text: 'Ran a command', detail: script });
	expect(toStep('Get-Content -LiteralPath "C:\\a.md"').text).toBe('Ran a command');
	expect(toStep('List files', 'ls -la')).toMatchObject({ text: 'Ran a command', detail: 'ls -la' });
	expect(toStep(`Read ${'a'.repeat(200)}`).text.length).toBeLessThan(100);
});

it('writes counts and sizes short', () => {
	expect([950, 1000, 1240, 9960, 34_400].map(shortCount)).toEqual(['950', '1k', '1.2k', '10k', '34k']);
	expect([1.4e9, 522e6].map(fileSize)).toEqual(['1.4 GB', '522 MB']);
});
