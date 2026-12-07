import { describe, expect, it } from 'vitest';
import type { Account } from '../../src/domain/accounts.js';
import { isDebitNormal, normalBalance } from '../../src/domain/accounts.js';
import {
  assertSufficientFunds,
  buildPostings,
  netByAccount,
  reversePostings,
} from '../../src/domain/journal.js';

const acct = (id: string, over: Partial<Account> = {}): Account => ({
  id,
  code: id,
  name: id,
  type: 'asset',
  currency: 'USD',
  allowNegative: true,
  status: 'open',
  version: 1,
  createdAt: new Date(0).toISOString(),
  ...over,
});

const accounts = new Map<string, Account>([
  ['bank', acct('bank')],
  ['wallet', acct('wallet', { type: 'liability', allowNegative: false })],
  ['fees', acct('fees', { type: 'revenue' })],
  ['eur', acct('eur', { currency: 'EUR' })],
  ['closed', acct('closed', { status: 'closed' })],
]);

describe('buildPostings', () => {
  it('produces signed postings for a balanced entry', () => {
    const postings = buildPostings(
      [
        { accountId: 'bank', direction: 'debit', amount: '1000' },
        { accountId: 'wallet', direction: 'credit', amount: 950 },
        { accountId: 'fees', direction: 'credit', amount: '50' },
      ],
      accounts,
    );
    expect(postings.map((p) => p.amount)).toEqual([1000n, -950n, -50n]);
    expect(postings.every((p) => p.currency === 'USD')).toBe(true);
  });

  it('rejects unbalanced entries with the imbalance per currency', () => {
    expect(() =>
      buildPostings(
        [
          { accountId: 'bank', direction: 'debit', amount: '100' },
          { accountId: 'wallet', direction: 'credit', amount: '90' },
        ],
        accounts,
      ),
    ).toThrow(
      expect.objectContaining({ code: 'UNBALANCED_ENTRY', details: { imbalance: { USD: '10' } } }),
    );
  });

  it('requires balance within each currency, not across currencies', () => {
    expect(() =>
      buildPostings(
        [
          { accountId: 'bank', direction: 'debit', amount: '100' },
          { accountId: 'eur', direction: 'credit', amount: '100' },
        ],
        accounts,
      ),
    ).toThrow(expect.objectContaining({ code: 'UNBALANCED_ENTRY' }));
  });

  it('rejects single-leg entries, unknown and closed accounts', () => {
    expect(() =>
      buildPostings([{ accountId: 'bank', direction: 'debit', amount: '1' }], accounts),
    ).toThrow(expect.objectContaining({ code: 'UNBALANCED_ENTRY' }));
    expect(() =>
      buildPostings(
        [
          { accountId: 'nope', direction: 'debit', amount: '1' },
          { accountId: 'bank', direction: 'credit', amount: '1' },
        ],
        accounts,
      ),
    ).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(() =>
      buildPostings(
        [
          { accountId: 'closed', direction: 'debit', amount: '1' },
          { accountId: 'bank', direction: 'credit', amount: '1' },
        ],
        accounts,
      ),
    ).toThrow(expect.objectContaining({ code: 'ACCOUNT_CLOSED' }));
  });
});

describe('assertSufficientFunds', () => {
  const debitWallet = (amount: bigint) =>
    [
      { accountId: 'wallet', amount, currency: 'USD' },
      { accountId: 'bank', amount: -amount, currency: 'USD' },
    ] as const;

  it('allows spending down to exactly zero', () => {
    // wallet is a liability: a credit balance of 500 is stored as -500.
    expect(() =>
      assertSufficientFunds(debitWallet(500n), accounts, new Map([['wallet', -500n]])),
    ).not.toThrow();
  });

  it('blocks overdrafts on non-negative accounts only', () => {
    expect(() =>
      assertSufficientFunds(debitWallet(501n), accounts, new Map([['wallet', -500n]])),
    ).toThrow(expect.objectContaining({ code: 'INSUFFICIENT_FUNDS' }));
    // bank allows negative balances.
    expect(() =>
      assertSufficientFunds(
        [
          { accountId: 'bank', amount: -10n, currency: 'USD' },
          { accountId: 'fees', amount: 10n, currency: 'USD' },
        ],
        accounts,
        new Map(),
      ),
    ).not.toThrow();
  });
});

describe('helpers', () => {
  it('nets postings per account and reverses them', () => {
    const p = [
      { accountId: 'a', amount: 5n, currency: 'USD' },
      { accountId: 'a', amount: -2n, currency: 'USD' },
      { accountId: 'b', amount: -3n, currency: 'USD' },
    ];
    expect(netByAccount(p)).toEqual(
      new Map([
        ['a', 3n],
        ['b', -3n],
      ]),
    );
    expect(reversePostings(p).map((x) => x.amount)).toEqual([-5n, 2n, 3n]);
  });

  it('reads balances on the normal side', () => {
    expect(isDebitNormal('asset')).toBe(true);
    expect(isDebitNormal('liability')).toBe(false);
    expect(normalBalance('liability', -700n)).toBe(700n);
    expect(normalBalance('expense', 300n)).toBe(300n);
  });
});
