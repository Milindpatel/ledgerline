import type { Account } from './accounts.js';
import { normalBalance } from './accounts.js';
import { DomainError } from './errors.js';
import { parsePositiveAmount } from './money.js';

export type Direction = 'debit' | 'credit';

export interface PostingInput {
  accountId: string;
  direction: Direction;
  amount: string | number;
}

/** A validated posting with a signed amount: debit > 0, credit < 0. */
export interface Posting {
  accountId: string;
  amount: bigint;
  currency: string;
}

/**
 * Validate a journal entry against the accounts it touches and return
 * signed postings. Enforces the double-entry invariant per currency.
 */
export function buildPostings(
  inputs: readonly PostingInput[],
  accounts: ReadonlyMap<string, Account>,
): Posting[] {
  if (inputs.length < 2) {
    throw new DomainError('UNBALANCED_ENTRY', 'a journal entry needs at least two postings');
  }

  const postings = inputs.map((p, i): Posting => {
    const account = accounts.get(p.accountId);
    if (!account) {
      throw new DomainError('NOT_FOUND', `account ${p.accountId} not found`, { posting: i });
    }
    if (account.status === 'closed') {
      throw new DomainError('ACCOUNT_CLOSED', `account ${account.code} is closed`, { posting: i });
    }
    const magnitude = parsePositiveAmount(p.amount, `postings[${i}].amount`);
    return {
      accountId: account.id,
      amount: p.direction === 'debit' ? magnitude : -magnitude,
      currency: account.currency,
    };
  });

  const totals = sumByCurrency(postings);
  const unbalanced = [...totals].filter(([, total]) => total !== 0n);
  if (unbalanced.length > 0) {
    throw new DomainError('UNBALANCED_ENTRY', 'debits must equal credits in every currency', {
      imbalance: Object.fromEntries(unbalanced.map(([c, t]) => [c, t.toString()])),
    });
  }
  return postings;
}

export function sumByCurrency(postings: readonly Posting[]): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const p of postings) totals.set(p.currency, (totals.get(p.currency) ?? 0n) + p.amount);
  return totals;
}

/** Net signed change per account for a set of postings. */
export function netByAccount(postings: readonly Posting[]): Map<string, bigint> {
  const net = new Map<string, bigint>();
  for (const p of postings) net.set(p.accountId, (net.get(p.accountId) ?? 0n) + p.amount);
  return net;
}

/**
 * Throw INSUFFICIENT_FUNDS if applying `postings` would push any
 * non-overdraftable account below zero on its normal side.
 */
export function assertSufficientFunds(
  postings: readonly Posting[],
  accounts: ReadonlyMap<string, Account>,
  currentBalances: ReadonlyMap<string, bigint>,
): void {
  for (const [accountId, delta] of netByAccount(postings)) {
    const account = accounts.get(accountId);
    if (!account || account.allowNegative) continue;
    const next = (currentBalances.get(accountId) ?? 0n) + delta;
    if (normalBalance(account.type, next) < 0n) {
      throw new DomainError(
        'INSUFFICIENT_FUNDS',
        `account ${account.code} has insufficient funds`,
        {
          accountId,
          available: normalBalance(account.type, currentBalances.get(accountId) ?? 0n).toString(),
        },
      );
    }
  }
}

/** The mirror-image postings that cancel out an entry. */
export function reversePostings(postings: readonly Posting[]): Posting[] {
  return postings.map((p) => ({ ...p, amount: -p.amount }));
}
