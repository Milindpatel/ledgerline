/**
 * Seed a small demo business: a payments wallet platform holding customer
 * balances, earning fees, in two currencies.
 */
import { loadConfig } from '../config.js';
import { migrate } from '../db/migrate.js';
import { createPool } from '../db/pool.js';
import { LedgerService } from '../services/ledgerService.js';

const pool = createPool(loadConfig().DATABASE_URL);
await migrate(pool);
const ledger = new LedgerService(pool);

const existing = await ledger.listAccounts();
if (existing.length > 0) {
  console.info('database already has accounts; skipping seed');
  await pool.end();
  process.exit(0);
}

const open = async (
  code: string,
  name: string,
  type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense',
  currency: string,
  allowNegative = true,
) => (await ledger.openAccount({ code, name, type, currency, allowNegative })).body.id;

const bank = await open('1000-bank-usd', 'Operating bank account', 'asset', 'USD');
const bankEur = await open('1001-bank-eur', 'EUR bank account', 'asset', 'EUR');
const alice = await open('2000-wallet-alice', 'Customer wallet: Alice', 'liability', 'USD', false);
const bob = await open('2001-wallet-bob', 'Customer wallet: Bob', 'liability', 'USD', false);
const carla = await open('2002-wallet-carla', 'Customer wallet: Carla', 'liability', 'EUR', false);
const equity = await open('3000-equity', "Owner's equity", 'equity', 'USD');
const fees = await open('4000-fee-revenue', 'Transfer fee revenue', 'revenue', 'USD');
const hosting = await open('5000-hosting', 'Hosting expense', 'expense', 'USD');

const post = (description: string, legs: [string, 'debit' | 'credit', number][]) =>
  ledger.postTransaction({
    description,
    postings: legs.map(([accountId, direction, amount]) => ({ accountId, direction, amount })),
  });

await post('Founder capital injection', [
  [bank, 'debit', 5_000_000],
  [equity, 'credit', 5_000_000],
]);
await post('Alice deposits $250.00', [
  [bank, 'debit', 25_000],
  [alice, 'credit', 25_000],
]);
await post('Bob deposits $80.00', [
  [bank, 'debit', 8_000],
  [bob, 'credit', 8_000],
]);
await post('Alice pays Bob $40.00 (+$0.50 fee)', [
  [alice, 'debit', 4_050],
  [bob, 'credit', 4_000],
  [fees, 'credit', 50],
]);
await post('Carla deposits €120.00', [
  [bankEur, 'debit', 12_000],
  [carla, 'credit', 12_000],
]);
const mistake = await post('Hosting invoice (posted twice by mistake)', [
  [hosting, 'debit', 9_900],
  [bank, 'credit', 9_900],
]);
await ledger.reverseTransaction(mistake.body.id, 'Reverse duplicate hosting invoice');

console.info('seeded demo ledger');
await pool.end();
