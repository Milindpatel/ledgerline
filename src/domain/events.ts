import type { AccountType } from './accounts.js';

/** Postings are stored in events with amounts as strings (JSON has no bigint). */
export interface StoredPosting {
  accountId: string;
  amount: string;
  currency: string;
}

export type LedgerEvent =
  | {
      type: 'AccountOpened';
      data: {
        id: string;
        code: string;
        name: string;
        accountType: AccountType;
        currency: string;
        allowNegative: boolean;
        openedAt: string;
      };
    }
  | { type: 'AccountRenamed'; data: { id: string; name: string } }
  | { type: 'AccountClosed'; data: { id: string; closedAt: string } }
  | {
      type: 'TransactionPosted';
      data: {
        id: string;
        description: string;
        effectiveAt: string;
        postedAt: string;
        postings: StoredPosting[];
        metadata: Record<string, string>;
        reversesId: string | null;
      };
    }
  | { type: 'TransactionReversed'; data: { id: string; reversalId: string } };

export type LedgerEventType = LedgerEvent['type'];

export interface RecordedEvent<E extends LedgerEvent = LedgerEvent> {
  seq: string;
  streamId: string;
  streamType: 'account' | 'transaction';
  version: number;
  type: E['type'];
  data: E['data'];
  recordedAt: string;
}

/** Public topic names used for webhooks. */
export const WEBHOOK_TOPICS: Record<LedgerEventType, string> = {
  AccountOpened: 'account.opened',
  AccountRenamed: 'account.renamed',
  AccountClosed: 'account.closed',
  TransactionPosted: 'transaction.posted',
  TransactionReversed: 'transaction.reversed',
};
