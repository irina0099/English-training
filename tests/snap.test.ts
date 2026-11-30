import { describe, expect, it } from 'vitest';
import { snapToWords } from '../src/reading/text';

const text = 'men. Symptoms of anxiety doesn’t discriminate; it can';
const pick = (from: string, to: string) => {
  const s = text.indexOf(from);
  const r = snapToWords(text, s, text.indexOf(to) + to.length);
  return text.slice(r.start, r.end);
};

describe('a selection of whole words', () => {
  it('reaches the edges of the words its ends are in', () => {
    expect(pick('ympto', 'ympto')).toBe('Symptoms');
    expect(pick('men.', 'Sympto')).toBe('men. Symptoms');
    expect(pick('doesn', 'discrimin')).toBe('doesn’t discriminate');
  });

  it('leaves out spaces and punctuation outside the words', () => {
    expect(pick(' Symptoms of ', ' Symptoms of ')).toBe('Symptoms of');
    expect(pick('discriminate;', 'discriminate;')).toBe('discriminate;');
    expect(pick('men', 'men')).toBe('men');
  });
});
