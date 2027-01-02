import { describe, expect, it } from 'vitest';
import { treeChangedSentence } from '../src/work-items/treeCheck.js';

describe("what a reviewer left in its checkout, as a line on the run", () => {
  it('says nothing for a clean checkout', () => {
    expect(treeChangedSentence({ changed: [], nested: [] })).toBeNull();
  });

  it('counts and names what differs and the repositories inside, and says that the verdict stands', () => {
    expect(treeChangedSentence({ changed: ['a.js', 'b.js', 'c.js', 'd.js'], nested: ['.undo-check'] })).toBe(
      'The reviewer did not leave its checkout clean: 4 paths differ from the commit ("a.js", "b.js", "c.js", and more); 1 repository is inside the checkout (".undo-check"). This is recorded only: the verdict stands.',
    );
    expect(treeChangedSentence({ changed: ['a.js'], nested: [] })).toBe('The reviewer did not leave its checkout clean: 1 path differs from the commit ("a.js"). This is recorded only: the verdict stands.');
  });

  // A file's name is the reviewed code's to choose.
  it('only counts a name that is not plain, and stays short whatever the names are', () => {
    expect(treeChangedSentence({ changed: ['<img src=x>', 'x'.repeat(81)], nested: ['a\nb'] })).toBe(
      'The reviewer did not leave its checkout clean: 2 paths differ from the commit; 1 repository is inside the checkout. This is recorded only: the verdict stands.',
    );
    const long = Array.from({ length: 500 }, (_, i) => `${'d'.repeat(70)}/${i}.js`);
    expect(treeChangedSentence({ changed: long, nested: long })!.length).toBeLessThan(700);
  });
});
