import { Types } from 'mongoose';
import {
  CSV_EXPORT_HEADER,
  centsToDecimal,
  CsvExportNames,
  CsvExportTransaction,
  escapeCsvCell,
  toCsvRow,
} from './csv-export.util';
import {
  ReimbursementStatus,
  TransactionType,
} from './schemas/transaction.schema';

const CHECKING = new Types.ObjectId('507f191e810c19729de860a1');
const SAVINGS = new Types.ObjectId('507f191e810c19729de860b2');
const CATEGORY = new Types.ObjectId('507f191e810c19729de860d4');
const LABEL = new Types.ObjectId('507f191e810c19729de86101');
const UNKNOWN = new Types.ObjectId('507f191e810c19729de869ff');

const names: CsvExportNames = {
  categories: new Map([[CATEGORY.toString(), 'Office']]),
  labels: new Map([[LABEL.toString(), 'Freelance']]),
  accounts: new Map([
    [CHECKING.toString(), 'Checking'],
    [SAVINGS.toString(), 'Savings, joint'],
  ]),
};

function txn(
  overrides: Partial<CsvExportTransaction> = {},
): CsvExportTransaction {
  return {
    date: new Date('2026-03-04T00:00:00.000Z'),
    type: TransactionType.EXPENSE,
    amountCents: 1234,
    accountId: CHECKING,
    categoryId: CATEGORY,
    payee: 'Paper Shop',
    ...overrides,
  };
}

describe('CSV_EXPORT_HEADER', () => {
  it('names the nine columns in order', () => {
    expect(CSV_EXPORT_HEADER).toBe(
      'Date,Payee,Category,Amount,Label,Reimbursement Status,Reimbursed Date,Notes,Account',
    );
  });
});

describe('escapeCsvCell', () => {
  it.each([
    ['a comma', 'Smith, Jones', '"Smith, Jones"'],
    ['a double quote', 'The "Best" Shop', '"The ""Best"" Shop"'],
    ['a line feed', 'line one\nline two', '"line one\nline two"'],
    ['a carriage return', 'line one\rline two', '"line one\rline two"'],
  ])('quotes text with %s', (_name, text, expected) => {
    expect(escapeCsvCell(text)).toBe(expected);
  });

  it.each([
    ['=', '=1+1', "'=1+1"],
    ['+', '+15551234', "'+15551234"],
    ['-', '-cmd', "'-cmd"],
    ['@', '@handle', "'@handle"],
    ['tab', '\tindented', "'\tindented"],
    // A carriage return also needs quoting.
    ['carriage return', '\rreturn', '"\'\rreturn"'],
  ])(
    'prefixes an apostrophe when text starts with %s',
    (_name, text, expected) => {
      expect(escapeCsvCell(text)).toBe(expected);
    },
  );

  it.each(['Whole Foods', 'a=b', 'Pay-Less', 'me@example.com', "'quoted'", ''])(
    'leaves ordinary text %j unchanged',
    (text) => {
      expect(escapeCsvCell(text)).toBe(text);
    },
  );

  it('adds the apostrophe before quoting when a cell needs both', () => {
    expect(escapeCsvCell('=SUM(A1,"B1")')).toBe('"\'=SUM(A1,""B1"")"');
  });
});

describe('centsToDecimal', () => {
  it.each([
    [5, TransactionType.EXPENSE, '-0.05'],
    [5, TransactionType.INCOME, '0.05'],
    [100, TransactionType.EXPENSE, '-1.00'],
    [100, TransactionType.INCOME, '1.00'],
    [123456, TransactionType.EXPENSE, '-1234.56'],
    [123456, TransactionType.INCOME, '1234.56'],
    [1234, TransactionType.TRANSFER, '-12.34'],
  ])('formats %i cents of %s as %s', (cents, type, expected) => {
    expect(centsToDecimal(cents, type)).toBe(expected);
  });
});

describe('toCsvRow', () => {
  it('fills all nine cells for a reimbursed business expense', () => {
    expect(
      toCsvRow(
        txn({
          labelId: LABEL,
          notes: 'Printer ink',
          reimbursement: {
            status: ReimbursementStatus.REIMBURSED,
            reimbursedAt: new Date('2026-03-20T00:00:00.000Z'),
          },
        }),
        names,
      ),
    ).toBe(
      '2026-03-04,Paper Shop,Office,-12.34,Freelance,reimbursed,2026-03-20,Printer ink,Checking',
    );
  });

  it('leaves the reimbursed date blank for an owed expense', () => {
    expect(
      toCsvRow(
        txn({
          labelId: LABEL,
          reimbursement: { status: ReimbursementStatus.OWED },
        }),
        names,
      ),
    ).toBe('2026-03-04,Paper Shop,Office,-12.34,Freelance,owed,,,Checking');
  });

  it('leaves optional cells blank and still writes nine cells', () => {
    const row = toCsvRow(
      txn({ payee: undefined, categoryId: undefined }),
      names,
    );
    expect(row).toBe('2026-03-04,,,-12.34,,,,,Checking');
    expect(row.split(',')).toHaveLength(9);
  });

  it('leaves the category, label and account blank when their ids are unknown', () => {
    expect(
      toCsvRow(
        txn({ categoryId: UNKNOWN, labelId: UNKNOWN, accountId: UNKNOWN }),
        names,
      ),
    ).toBe('2026-03-04,Paper Shop,,-12.34,,,,,');
  });

  it('writes a positive amount for income', () => {
    expect(
      toCsvRow(txn({ type: TransactionType.INCOME, payee: 'Client' }), names),
    ).toBe('2026-03-04,Client,Office,12.34,,,,,Checking');
  });

  describe('transfers', () => {
    const transfer = {
      type: TransactionType.TRANSFER,
      categoryId: undefined,
      transferAccountId: SAVINGS,
    };

    // An edit can store an empty payee, so it falls back like a missing one.
    it.each([
      ['no payee', undefined],
      ['an empty payee', ''],
    ])('names the destination account when there is %s', (_name, payee) => {
      expect(toCsvRow(txn({ ...transfer, payee }), names)).toBe(
        '2026-03-04,"Transfer to Savings, joint",,-12.34,,,,,Checking',
      );
    });

    it('keeps its own payee when it has one', () => {
      expect(toCsvRow(txn({ ...transfer, payee: 'Rainy day' }), names)).toBe(
        '2026-03-04,Rainy day,,-12.34,,,,,Checking',
      );
    });

    it('leaves the payee blank when the destination account is unknown', () => {
      expect(
        toCsvRow(
          txn({ ...transfer, payee: undefined, transferAccountId: UNKNOWN }),
          names,
        ),
      ).toBe('2026-03-04,,,-12.34,,,,,Checking');
    });

    it('leaves the category blank even if the row stores one', () => {
      expect(
        toCsvRow(
          txn({ ...transfer, payee: 'Rainy day', categoryId: CATEGORY }),
          names,
        ),
      ).toBe('2026-03-04,Rainy day,,-12.34,,,,,Checking');
    });
  });

  it('uses the UTC day for a date late in the UTC day', () => {
    const row = toCsvRow(
      txn({
        date: new Date('2026-12-31T23:59:59.999Z'),
        labelId: LABEL,
        reimbursement: {
          status: ReimbursementStatus.REIMBURSED,
          reimbursedAt: new Date('2027-01-31T23:30:00.000Z'),
        },
      }),
      names,
    );
    expect(row).toBe(
      '2026-12-31,Paper Shop,Office,-12.34,Freelance,reimbursed,2027-01-31,,Checking',
    );
  });

  it('escapes every text cell but never the amount', () => {
    const risky: CsvExportNames = {
      categories: new Map([[CATEGORY.toString(), '=cat']]),
      labels: new Map([[LABEL.toString(), '+label']]),
      accounts: new Map([[CHECKING.toString(), '@account']]),
    };
    expect(
      toCsvRow(
        txn({ payee: '-payee', labelId: LABEL, notes: 'a, "b"' }),
        risky,
      ),
    ).toBe(`2026-03-04,'-payee,'=cat,-12.34,'+label,,,"a, ""b""",'@account`);
  });
});
