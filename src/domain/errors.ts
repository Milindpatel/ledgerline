export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'UNBALANCED_ENTRY'
  | 'CURRENCY_MISMATCH'
  | 'ACCOUNT_CLOSED'
  | 'INSUFFICIENT_FUNDS'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'ALREADY_REVERSED'
  | 'PRECONDITION_REQUIRED';

const STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  UNBALANCED_ENTRY: 422,
  CURRENCY_MISMATCH: 422,
  ACCOUNT_CLOSED: 422,
  INSUFFICIENT_FUNDS: 422,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  ALREADY_REVERSED: 409,
  PRECONDITION_REQUIRED: 428,
};

/** An expected, client-facing error. Anything else is a 500. */
export class DomainError extends Error {
  readonly status: number;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DomainError';
    this.status = STATUS[code];
  }
}
