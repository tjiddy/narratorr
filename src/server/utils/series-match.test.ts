import { describe, expect, it } from 'vitest';
import type { BookMetadata } from '@core/metadata/index.js';
import { normalizeSeriesName } from './series-normalize.js';
import { findMatchingSeriesRef } from './series-match.js';

const target = (name: string) => ({ asin: null, normalizedName: normalizeSeriesName(name) });
const product = (overrides: Partial<BookMetadata>) => ({ title: 'Scarred', authors: [], ...overrides }) as BookMetadata;

describe('findMatchingSeriesRef — name arm uses the series identity fold', () => {
  it.each([
    ['a leading article', 'The Never After Series', 'Never After'],
    ['a trailing suffix', 'Never After', 'Never After Saga'],
    ['both at once', 'Never After', 'The Never After Series'],
  ])('matches seriesPrimary across %s', (_label, library, provider) => {
    const ref = findMatchingSeriesRef(product({ seriesPrimary: { name: provider, position: 2 } }), target(library));

    expect(ref).toEqual({ name: provider, asin: null, position: 2 });
  });

  it('matches the raw series list across spellings, skipping a broader universe', () => {
    const ref = findMatchingSeriesRef(
      product({ series: [{ name: 'Villains Universe', position: 9 }, { name: 'The Never After Series', position: 2 }] }),
      target('Never After'),
    );

    expect(ref).toEqual({ name: 'The Never After Series', asin: null, position: 2 });
  });

  it('rejects a genuinely different name, and a nonmatching seriesPrimary never falls through', () => {
    expect(findMatchingSeriesRef(product({ seriesPrimary: { name: 'Never After Again', position: 1 } }), target('Never After'))).toBeNull();
    expect(findMatchingSeriesRef(
      product({ seriesPrimary: { name: 'Villains', position: 1 }, series: [{ name: 'Never After', position: 2 }] }),
      target('Never After'),
    )).toBeNull();
  });
});
