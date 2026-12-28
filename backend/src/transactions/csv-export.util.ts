import type { Types } from 'mongoose';
import {
  ReimbursementStatus,
  TransactionType,
} from './schemas/transaction.schema';

export const CSV_EXPORT_HEADER =
  'Date,Payee,Category,Amount,Label,Reimbursement Status,Reimbursed Date,Notes,Account';

// The fields of a lean transaction document that the export reads.
export interface CsvExportTransaction {
  date: Date;
  type: TransactionType;
  amountCents: number;
  accountId: Types.ObjectId;
  transferAccountId?: Types.ObjectId | null;
  categoryId?: Types.ObjectId | null;
  labelId?: Types.ObjectId | null;
  payee?: string | null;
  notes?: string | null;
  reimbursement?: {
    status: ReimbursementStatus;
    reimbursedAt?: Date | null;
  } | null;
}

// Names keyed by id string.
export interface CsvExportNames {
  categories: Map<string, string>;
  labels: Map<string, string>;
  accounts: Map<string, string>;
}

// Spreadsheets run a cell that starts with one of these as a formula.
const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

/**
 * Make text safe for one CSV cell. An apostrophe in front stops a spreadsheet
 * from running the text as a formula. Quoting follows RFC 4180.
 */
export function escapeCsvCell(text: string): string {
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * Format a positive cent amount with two decimals, negative for an expense or
 * a transfer. Works on the digits, so no float rounding can reach the file.
 */
export function centsToDecimal(
  amountCents: number,
  type: TransactionType,
): string {
  const digits = String(amountCents).padStart(3, '0');
  const sign = type === TransactionType.INCOME ? '' : '-';
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function utcDateCell(date: Date | null | undefined): string {
  return date ? date.toISOString().slice(0, 10) : '';
}

function nameOf(
  names: Map<string, string>,
  id: Types.ObjectId | null | undefined,
): string {
  return id ? (names.get(id.toString()) ?? '') : '';
}

// A row switched from an expense to a transfer can keep its old payee, which
// would make the transfer read as an expense. So a transfer always names its
// destination account and ignores the stored payee.
function payeeText(tx: CsvExportTransaction, names: CsvExportNames): string {
  if (tx.type !== TransactionType.TRANSFER) {
    return tx.payee ?? '';
  }
  const destination = nameOf(names.accounts, tx.transferAccountId);
  return destination ? `Transfer to ${destination}` : 'Transfer';
}

/** One CSV line in CSV_EXPORT_HEADER order, without a line terminator. */
export function toCsvRow(
  tx: CsvExportTransaction,
  names: CsvExportNames,
): string {
  const category =
    tx.type === TransactionType.TRANSFER
      ? ''
      : nameOf(names.categories, tx.categoryId);
  return [
    utcDateCell(tx.date),
    escapeCsvCell(payeeText(tx, names)),
    escapeCsvCell(category),
    centsToDecimal(tx.amountCents, tx.type),
    escapeCsvCell(nameOf(names.labels, tx.labelId)),
    tx.reimbursement?.status ?? '',
    utcDateCell(tx.reimbursement?.reimbursedAt),
    escapeCsvCell(tx.notes ?? ''),
    escapeCsvCell(nameOf(names.accounts, tx.accountId)),
  ].join(',');
}
