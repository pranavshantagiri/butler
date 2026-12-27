import { expect, it } from 'vitest';
import { toList, wantsGroups, wantsList } from '../src/lists';

it('knows a plain request for a list from anything else', () => {
	expect(['make this a checklist', 'Can you turn these lines into a to-do list?', 'convert it to checkboxes'].map(wantsList)).toEqual(Array(3).fill('checklist'));
	expect(['turn this into a bullet list', 'make this bullet points please'].map(wantsList)).toEqual(['bullets', 'bullets']);
	expect(wantsList('make the selected text a numbered list')).toBe('numbers');
	for (const no of ['make a checklist for my trip', 'make this a checklist sorted by date', 'what is a checklist?', 'make this shorter', 'add tasks to this']) expect(wantsList(no)).toBeNull();
});

it('knows a request to group by tag', () => {
	expect(['group this note by tag', 'Can you sort it by tags?'].every(wantsGroups)).toBe(true);
	expect(['group my notes by tag', 'group this by date', 'group this note by tag and delete the rest'].some(wantsGroups)).toBe(false);
});

it('marks lines and keeps empty ones, indentation and ticks', () => {
	const text = 'a \n\n* b\n\t2. c\n- [x] d';
	expect(toList(text, 'checklist')).toBe('- [ ] a\n\n- [ ] b\n\t- [ ] c\n- [x] d');
	expect(toList(text, 'bullets')).toBe('- a\n\n- b\n\t- c\n- d');
	expect(toList(text, 'numbers')).toBe('1. a\n\n2. b\n\t1. c\n3. d');
});
