import type { Account, AccountType } from '../domain/accounts.js';
import { normalBalance } from '../domain/accounts.js';

/** API-facing shapes. All money is a string of minor units (JSON has no bigint). */

export interface AccountView {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  allowNegative: boolean;
  status: 'open' | 'closed';
  version: number;
  createdAt: string;
  balance: {
    /** Balance on the account's normal side (what an accountant reads). */
    normal: string;
    debits: string;
    credits: string;
  };
}

export interface PostingView {
  accountId: string;
  accountCode: string;
  direction: 'debit' | 'credit';
  amount: string;
  currency: string;
}

export interface TransactionView {
  id: string;
  description: string;
  effectiveAt: string;
  postedAt: string;
  reversesId: string | null;
  reversedBy: string | null;
  metadata: Record<string, string>;
  postings: PostingView[];
}

export interface AccountRow {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  allow_negative: boolean;
  status: 'open' | 'closed';
  version: number;
  created_at: Date;
  debits: string;
  credits: string;
  balance: string;
}

export function rowToAccount(r: AccountRow): Account {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    type: r.type,
    currency: r.currency,
    allowNegative: r.allow_negative,
    status: r.status,
    version: r.version,
    createdAt: r.created_at.toISOString(),
  };
}

export function rowToAccountView(r: AccountRow): AccountView {
  return {
    ...rowToAccount(r),
    balance: {
      normal: normalBalance(r.type, BigInt(r.balance)).toString(),
      debits: r.debits,
      credits: r.credits,
    },
  };
}
