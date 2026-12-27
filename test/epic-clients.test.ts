import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findOwned } from '../src/epic/api.ts';
import { makeGame } from './helpers.ts';
import type { Entitlement } from '../src/types.ts';

const entitlements = JSON.parse(
  await readFile(join(import.meta.dirname, 'fixtures', 'entitlements.json'), 'utf8')
) as Entitlement[];

describe('findOwned', () => {
  it('matches active entitlements by catalog item id or offer id case-insensitively', () => {
    const catalogMatch = findOwned(
      entitlements,
      makeGame({ namespace: 'weekly-ns', offerId: 'weekly-offer', catalogItemIds: ['cat-weekly'] })
    );
    assert.equal(catalogMatch?.id, 'ent-1');

    const offerMatch = findOwned(
      entitlements,
      makeGame({ namespace: 'weekly-ns', offerId: 'cat-weekly', catalogItemIds: [] })
    );
    assert.equal(offerMatch?.id, 'ent-1');

    const caseMatch = findOwned(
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
    assert.equal(caseMatch?.id, 'ent-case');

    const ordered = [...entitlements].reverse();
    assert.equal(
      findOwned(ordered, makeGame({ namespace: 'weekly-ns', offerId: 'weekly-offer', catalogItemIds: ['cat-weekly'] }))?.id,
      'ent-1'
    );
    assert.equal(
      findOwned(ordered, makeGame({ namespace: 'other-ns', offerId: 'other-offer', catalogItemIds: ['cat-weekly'] }))?.id,
      'ent-3'
    );
  });

  it('ignores revoked, missing, and empty entitlements', () => {
    assert.equal(
      findOwned(entitlements, makeGame({ namespace: 'bundle-ns', offerId: 'bundle-offer', catalogItemIds: ['cat-bundle'] })),
      undefined
    );
    assert.equal(findOwned(entitlements, makeGame({ namespace: 'weekly-ns', offerId: '', catalogItemIds: [] })), undefined);
    assert.equal(findOwned(entitlements, makeGame({ namespace: 'missing-ns', offerId: 'missing-offer' })), undefined);
    assert.equal(findOwned([], makeGame({})), undefined);
  });

  it('matches active entitlements regardless of grant type or active flag', () => {
    const base: Entitlement = {
      id: 'ent-a',
      namespace: 'ns',
      catalogItemId: 'cat',
      status: 'ACTIVE',
      entitlementName: 'grant'
    };
    const withExtra = (extra: Record<string, unknown>): Entitlement => ({ ...base, ...extra });
    const game = makeGame({ namespace: 'ns', offerId: 'offer', catalogItemIds: ['cat'] });
    assert.equal(findOwned([withExtra({ entitlementType: 'AUDIENCE' })], game)?.id, 'ent-a');
    assert.equal(findOwned([withExtra({ active: false })], game)?.id, 'ent-a');
    assert.equal(
      findOwned([{ ...base, status: undefined } as unknown as Entitlement], game),
      undefined
    );
    assert.equal(findOwned([{ ...base, status: '' }], game), undefined);
  });

  it('matches either offer id or catalog item id when both are present', () => {
    const mixed: Entitlement[] = [
      { id: 'ent-offer', namespace: 'ns', catalogItemId: 'shared-offer', status: 'ACTIVE', entitlementName: 'offer-match' },
      { id: 'ent-cat', namespace: 'ns', catalogItemId: 'cat-real', status: 'ACTIVE', entitlementName: 'catalog-match' }
    ];
    const catalogOnly = makeGame({ namespace: 'ns', offerId: 'different-offer', catalogItemIds: ['cat-real'] });
    assert.equal(findOwned(mixed, catalogOnly)?.id, 'ent-cat');

    const withCatalog = makeGame({ namespace: 'ns', offerId: 'shared-offer', catalogItemIds: ['cat-real'] });
    assert.equal(findOwned(mixed, withCatalog)?.id, 'ent-offer');

    const missingCatalog = makeGame({ namespace: 'ns', offerId: 'shared-offer', catalogItemIds: ['cat-missing'] });
    assert.equal(findOwned(mixed, missingCatalog)?.id, 'ent-offer');

    const offerOnly = makeGame({ namespace: 'ns', offerId: 'shared-offer', catalogItemIds: [] });
    assert.equal(findOwned(mixed, offerOnly)?.id, 'ent-offer');
  });
});
