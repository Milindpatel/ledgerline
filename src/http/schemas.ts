import { z } from 'zod';
import { ACCOUNT_TYPES } from '../domain/accounts.js';
import { DomainError } from '../domain/errors.js';
import { WEBHOOK_TOPICS } from '../domain/events.js';

const isoDate = z.iso.datetime({ offset: true });
const amount = z.union([z.string(), z.number().int()]);

export const OpenAccountBody = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'code may contain letters, digits, . _ : -'),
  name: z.string().trim().min(1).max(200),
  type: z.enum(ACCOUNT_TYPES),
  currency: z.string().regex(/^[A-Z]{3}$/, 'currency must be a 3-letter ISO 4217 code'),
  allowNegative: z.boolean().optional(),
});

export const RenameAccountBody = z.object({ name: z.string().trim().min(1).max(200) });

export const PostTransactionBody = z.object({
  description: z.string().trim().min(1).max(500),
  effectiveAt: isoDate.optional(),
  metadata: z
    .record(z.string().max(64), z.string().max(500))
    .refine((m) => Object.keys(m).length <= 20, 'at most 20 metadata keys')
    .optional(),
  postings: z
    .array(
      z.object({
        accountId: z.string().min(1),
        direction: z.enum(['debit', 'credit']),
        amount,
      }),
    )
    .min(2)
    .max(100),
});

export const ReverseBody = z
  .object({ description: z.string().trim().min(1).max(500).optional() })
  .optional()
  .default({});

export const ListTransactionsQuery = z.object({
  accountId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
});

export const BalanceQuery = z.object({ at: isoDate.optional() });
export const StatementQuery = z.object({ from: isoDate.optional(), to: isoDate.optional() });
export const EventsQuery = z.object({
  after: z.string().regex(/^\d+$/).default('0'),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

const topics: [string, ...string[]] = ['*', ...Object.values(WEBHOOK_TOPICS)];
export const CreateWebhookBody = z.object({
  url: z.url({ protocol: /^https?$/ }),
  eventTypes: z.array(z.enum(topics)).min(1),
});

export const IdParam = z.object({ id: z.string().min(1) });

/** Parse with zod, converting failures into a 400 DomainError. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new DomainError('VALIDATION_ERROR', 'request validation failed', {
      issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

export function parseIfMatch(header: string | string[] | undefined): number {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) {
    throw new DomainError(
      'PRECONDITION_REQUIRED',
      'If-Match header with the account version is required',
    );
  }
  const m = /^(?:W\/)?"?(\d+)"?$/.exec(raw.trim());
  if (!m)
    throw new DomainError('VALIDATION_ERROR', 'If-Match must be an account version, e.g. "3"');
  return Number(m[1]);
}

export function idempotencyKey(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined) return undefined;
  if (!/^[\w.:-]{8,255}$/.test(raw)) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Idempotency-Key must be 8-255 characters of letters, digits, _ . : -',
    );
  }
  return raw;
}
