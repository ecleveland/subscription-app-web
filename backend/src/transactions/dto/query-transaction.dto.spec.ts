import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ExportTransactionsQueryDto } from './export-transactions-query.dto';
import { QueryTransactionDto } from './query-transaction.dto';

describe.each([
  ['QueryTransactionDto', QueryTransactionDto],
  ['ExportTransactionsQueryDto', ExportTransactionsQueryDto],
])('%s dates', (_name, Dto) => {
  const invalidFields = async (query: Record<string, unknown>) =>
    (await validate(plainToInstance(Dto, query))).map((e) => e.property);

  describe.each(['dateFrom', 'dateTo'])('%s', (field) => {
    // All valid ISO 8601, but new Date() cannot parse them.
    it.each(['20260101', '2026-W05', '2026-06-15T10', '2026-166'])(
      'rejects %s',
      async (value) => {
        expect(await invalidFields({ [field]: value })).toEqual([field]);
      },
    );

    // JavaScript parses these, but they are not ISO 8601.
    it.each(['June 15, 2026', '2026/06/15'])(
      'still rejects %s',
      async (value) => {
        expect(await invalidFields({ [field]: value })).toEqual([field]);
      },
    );

    it.each(['2026-06-15', '2026-06-15T10:00:00.000Z'])(
      'accepts %s',
      async (value) => {
        expect(await invalidFields({ [field]: value })).toEqual([]);
      },
    );
  });

  it('accepts a query with no dates', async () => {
    expect(await invalidFields({})).toEqual([]);
  });
});
