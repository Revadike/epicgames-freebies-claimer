import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findOwned } from '../src/epic/api.ts';
import type { Entitlement, FreeGame } from '../src/types.ts';

const entitlements = JSON.parse(
  await readFile(join(import.meta.dirname, 'fixtures', 'entitlements.json'), 'utf8')
) as Entitlement[];

const makeGame = (overrides: Partial<FreeGame> = {}): FreeGame => ({
  title: 'Game',
  namespace: 'weekly-ns',
  offerId: 'weekly-offer',
  slug: 'game',
  offerType: 'BASE_GAME',
  isCodeRedemptionOnly: false,
  originalPrice: 1999,
  discountPrice: 0,
  currencyCode: 'USD',
  start: '2026-12-17T00:00:00.000Z',
  end: '2026-12-24T00:00:00.000Z',
  source: 'feed',
  catalogItemIds: [],
  ...overrides
});

describe('findOwned', () => {
  it('matches an active entitlement by catalog item id in the same namespace', () => {
    const owned = findOwned(
      entitlements,
      makeGame({ namespace: 'weekly-ns', offerId: 'weekly-offer', catalogItemIds: ['cat-weekly'] })
    );
    assert.equal(owned?.id, 'ent-1');
  });

  it('matches an active entitlement by offer id when catalog ids are absent', () => {
    const owned = findOwned(
      entitlements,
      makeGame({ namespace: 'weekly-ns', offerId: 'cat-weekly', catalogItemIds: [] })
    );
    assert.equal(owned?.id, 'ent-1');
  });

  it('compares namespace, catalog item id, and status case-insensitively', () => {
    const owned = findOwned(
      [
        {
          id: 'ent-case',
          namespace: 'WEEKLY-NS',
          catalogItemId: 'CAT-WEEKLY',
          status: 'active',
          entitlementName: 'case'
        }
      ],
      makeGame({ namespace: 'weekly-ns', offerId: '', catalogItemIds: ['cat-weekly'] })
    );
    assert.equal(owned?.id, 'ent-case');
  });

  it('ignores revoked entitlements and entitlements in other namespaces', () => {
    assert.equal(
      findOwned(entitlements, makeGame({ namespace: 'bundle-ns', offerId: 'bundle-offer', catalogItemIds: ['cat-bundle'] })),
      undefined
    );

    const ordered = [...entitlements].reverse();
    const owned = findOwned(
      ordered,
      makeGame({ namespace: 'weekly-ns', offerId: 'weekly-offer', catalogItemIds: ['cat-weekly'] })
    );
    assert.equal(owned?.id, 'ent-1');
    const other = findOwned(
      ordered,
      makeGame({ namespace: 'other-ns', offerId: 'other-offer', catalogItemIds: ['cat-weekly'] })
    );
    assert.equal(other?.id, 'ent-3');
  });

  it('returns undefined when no ids are available or nothing matches', () => {
    assert.equal(findOwned(entitlements, makeGame({ namespace: 'weekly-ns', offerId: '', catalogItemIds: [] })), undefined);
    assert.equal(findOwned(entitlements, makeGame({ namespace: 'missing-ns', offerId: 'missing-offer' })), undefined);
    assert.equal(findOwned([], makeGame({})), undefined);
  });
});
