import { describe, expect, it } from 'vitest';
import { normalizeSeriesName } from './series-normalize.js';

describe('normalizeSeriesName', () => {
  it('lowercases and collapses non-alphanumeric runs', () => {
    expect(normalizeSeriesName('Wax & Wayne')).toBe('wax wayne');
    expect(normalizeSeriesName("Hitchhiker's Guide")).toBe('hitchhiker s guide');
    expect(normalizeSeriesName('  multiple   spaces  ')).toBe('multiple spaces');
  });

  it('folds the provider spellings of one series onto one key', () => {
    const key = normalizeSeriesName('Never After');
    expect(key).toBe('never after');
    expect(normalizeSeriesName('The Never After Series')).toBe(key);
    expect(normalizeSeriesName('the never-after saga')).toBe(key);
    expect(normalizeSeriesName('The Never After Trilogy')).toBe(key);
    expect(normalizeSeriesName('Never After Novella')).toBe(key);
  });

  it('strips to a fixed point, so re-folding a key is a no-op', () => {
    expect(normalizeSeriesName('The The Band')).toBe('band');
    expect(normalizeSeriesName('Red Rising Saga Series')).toBe('red rising');
    for (const name of ['The The Band', 'Red Rising Saga Series', 'The Stormlight Archive', 'Series 2', '三体']) {
      const key = normalizeSeriesName(name);
      expect(normalizeSeriesName(key)).toBe(key);
    }
  });

  it('strips only a whole leading article and whole trailing suffix words', () => {
    expect(normalizeSeriesName('Theodore Boone')).toBe('theodore boone');
    expect(normalizeSeriesName('Expanse Novellas')).toBe('expanse novellas');
    expect(normalizeSeriesName('Sagas of the North')).toBe('sagas of the north');
    expect(normalizeSeriesName('Mistborn Sagas')).toBe('mistborn sagas');
  });

  it('keeps a name that is only an article or only a suffix word', () => {
    expect(normalizeSeriesName('The')).toBe('the');
    expect(normalizeSeriesName('Saga')).toBe('saga');
    expect(normalizeSeriesName('The Series')).toBe('series');
  });

  it('folds an all-non-Latin or all-punctuation name to the empty key', () => {
    expect(normalizeSeriesName('三体')).toBe('');
    expect(normalizeSeriesName('!!!')).toBe('');
  });
});
