export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export interface Account {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  allowNegative: boolean;
  status: 'open' | 'closed';
  version: number;
  createdAt: string;
}

/** Asset and expense accounts increase with debits; the rest with credits. */
export function isDebitNormal(type: AccountType): boolean {
  return type === 'asset' || type === 'expense';
}

/**
 * Convert a signed ledger balance (debits positive, credits negative) into
 * the balance as an accountant would read it on the account's normal side.
 */
export function normalBalance(type: AccountType, signedBalance: bigint): bigint {
  return isDebitNormal(type) ? signedBalance : -signedBalance;
}
