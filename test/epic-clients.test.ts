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
});
