import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { TransactionsService } from './transactions.service';
import { CSV_EXPORT_HEADER } from './csv-export.util';
import {
  ReimbursementStatus,
  Transaction,
  TransactionType,
} from './schemas/transaction.schema';
import { AccountsService } from '../accounts/accounts.service';
import { CategoriesService } from '../categories/categories.service';
import { LabelsService } from '../labels/labels.service';

const HOUSEHOLD_ID = '507f191e810c19729de860ea';
const MEMBER_ID = '507f191e810c19729de860e1';
const ACC_A = '507f191e810c19729de860a1';
const ACC_B = '507f191e810c19729de860b2';
const ACC_C = '507f191e810c19729de860c3';
const CAT_ID = '507f191e810c19729de860d4';
const TXN_ID = '507f191e810c19729de860f5';
const OTHER_HOUSEHOLD_ID = '507f191e810c19729de860eb';
const LABEL_ID = '507f191e810c19729de86101';
const OTHER_LABEL_ID = '507f191e810c19729de86102';
const INCOME_TXN_ID = '507f191e810c19729de86103';

function createChainable(resolvedValue: any = null) {
  const chain: any = {};
  chain.sort = jest.fn().mockReturnValue(chain);
  chain.skip = jest.fn().mockReturnValue(chain);
  chain.limit = jest.fn().mockReturnValue(chain);
  chain.select = jest.fn().mockReturnValue(chain);
  chain.lean = jest.fn().mockReturnValue(chain);
  chain.exec = jest.fn().mockResolvedValue(resolvedValue);
  // Like a Mongoose cursor, this is its own async iterator and has no return
  // method, so leaving a for await loop early does not close it.
  chain.closeCursor = jest.fn().mockResolvedValue(undefined);
  chain.cursor = jest.fn().mockImplementation(() => {
    const rows = [...(resolvedValue ?? [])];
    const cursor = {
      next: () =>
        Promise.resolve(
          rows.length > 0
            ? { value: rows.shift(), done: false }
            : { value: undefined, done: true },
        ),
      close: chain.closeCursor,
      [Symbol.asyncIterator]: () => cursor,
    };
    return cursor;
  });
  return chain;
}

// A stored transaction doc shape for findById-based paths.
function txnDoc(overrides: Record<string, any> = {}) {
  return {
    _id: new Types.ObjectId(TXN_ID),
    householdId: new Types.ObjectId(HOUSEHOLD_ID),
    accountId: new Types.ObjectId(ACC_A),
    categoryId: new Types.ObjectId(CAT_ID),
    transferAccountId: undefined,
    memberId: new Types.ObjectId(MEMBER_ID),
    type: TransactionType.EXPENSE,
    amountCents: 4200,
    date: new Date('2026-06-01'),
    tags: [],
    cleared: false,
    save: jest.fn().mockImplementation(function (this: any) {
      return Promise.resolve(this);
    }),
    ...overrides,
  };
}

describe('TransactionsService', () => {
  let service: TransactionsService;
  let mockModel: any;
  let txnSave: jest.Mock;
  let accountsService: {
    findOne: jest.Mock;
    findAll: jest.Mock;
    applyBalanceDelta: jest.Mock;
  };
  let categoriesService: {
    findInHousehold: jest.Mock;
    listCategories: jest.Mock;
    resolveImportCategories: jest.Mock;
  };
  let labelsService: {
    list: jest.Mock;
    assertAssignable: jest.Mock;
    assertAssignableIfChanged: jest.Mock;
  };

  beforeEach(async () => {
    txnSave = jest.fn().mockImplementation(function (this: any) {
      return Promise.resolve({ _id: new Types.ObjectId(TXN_ID), ...this });
    });
    mockModel = jest
      .fn()
      .mockImplementation((dto) => ({ ...dto, save: txnSave }));
    mockModel.find = jest.fn().mockReturnValue(createChainable([]));
    mockModel.findById = jest.fn().mockReturnValue(createChainable(null));
    mockModel.findOne = jest.fn().mockReturnValue(createChainable(null));
    mockModel.countDocuments = jest.fn().mockReturnValue(createChainable(0));
    mockModel.deleteOne = jest
      .fn()
      .mockReturnValue(createChainable({ deletedCount: 1 }));
    mockModel.updateMany = jest
      .fn()
      .mockReturnValue(createChainable({ modifiedCount: 0 }));
    // Echo the inserted docs back so importTransactions derives its imported
    // count and balance delta from what "persisted".
    mockModel.insertMany = jest
      .fn()
      .mockImplementation((docs) => Promise.resolve(docs));
    mockModel.aggregate = jest.fn().mockReturnValue(createChainable([]));
    // sumLedgerDeltasByAccount references the collection name for its
    // $unionWith self-join; the real Mongoose model exposes it here.
    mockModel.collection = { name: 'transactions' };

    accountsService = {
      findOne: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(ACC_A) }),
      findAll: jest.fn().mockResolvedValue([]),
      applyBalanceDelta: jest.fn().mockResolvedValue(undefined),
    };
    categoriesService = {
      listCategories: jest.fn().mockResolvedValue([]),
      findInHousehold: jest
        .fn()
        .mockResolvedValue({ _id: new Types.ObjectId(CAT_ID) }),
      resolveImportCategories: jest.fn().mockResolvedValue({
        byName: new Map([['groceries', new Types.ObjectId(CAT_ID)]]),
        fallbackId: new Types.ObjectId(CAT_ID),
      }),
    };

    labelsService = {
      list: jest.fn().mockResolvedValue([]),
      assertAssignable: jest.fn().mockResolvedValue(undefined),
      // The real change check over the mocked lookup, so these cases still
      // pin down when a label gets validated.
      assertAssignableIfChanged: jest.fn(
        (...args: Parameters<LabelsService['assertAssignableIfChanged']>) =>
          LabelsService.prototype.assertAssignableIfChanged.apply(
            labelsService as unknown as LabelsService,
            args,
          ),
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        { provide: getModelToken(Transaction.name), useValue: mockModel },
        { provide: AccountsService, useValue: accountsService },
        { provide: CategoriesService, useValue: categoriesService },
        { provide: LabelsService, useValue: labelsService },
      ],
    }).compile();

    module.useLogger(false);
    service = module.get<TransactionsService>(TransactionsService);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.clearAllMocks());

  describe('create — balance effects', () => {
    const base = { accountId: ACC_A, date: '2026-06-17', amountCents: 4200 };

    it('expense decreases the account balance by the amount', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...base,
        type: TransactionType.EXPENSE,
        categoryId: CAT_ID,
      });

      expect(accountsService.applyBalanceDelta).toHaveBeenCalledTimes(1);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        -4200,
      );
    });

    it('income increases the account balance by the amount', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...base,
        amountCents: 5000,
        type: TransactionType.INCOME,
        categoryId: CAT_ID,
      });

      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        5000,
      );
    });

    it('transfer moves the amount from source to destination', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        accountId: ACC_A,
        date: '2026-06-17',
        amountCents: 10000,
        type: TransactionType.TRANSFER,
        transferAccountId: ACC_B,
      });

      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        -10000,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_B,
        10000,
      );
    });

    it('stores the categoryId for income/expense and omits the transfer account', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...base,
        type: TransactionType.EXPENSE,
        categoryId: CAT_ID,
      });
      const built = mockModel.mock.calls[0][0];
      expect(built.categoryId).toBeDefined();
      expect(built.transferAccountId).toBeUndefined();
      expect(built.memberId.toString()).toBe(MEMBER_ID);
    });

    it('omits the category for a transfer', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        accountId: ACC_A,
        date: '2026-06-17',
        amountCents: 10000,
        type: TransactionType.TRANSFER,
        transferAccountId: ACC_B,
        // even if a stray categoryId is sent, normalize drops it
        categoryId: CAT_ID,
      });
      const built = mockModel.mock.calls[0][0];
      expect(built.categoryId).toBeUndefined();
      expect(built.transferAccountId).toBeDefined();
    });
  });

  describe('create — validation', () => {
    it('rejects income/expense without a category', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });

    it('rejects a transfer without a destination account', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 10000,
          type: TransactionType.TRANSFER,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a transfer to the same account', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 10000,
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_A,
        }),
      ).rejects.toThrow(/two different accounts/);
    });

    it("rejects an account that isn't in the household (400, not 404)", async () => {
      accountsService.findOne.mockRejectedValueOnce(new NotFoundException());

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
          categoryId: CAT_ID,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("rejects a category that isn't in the household", async () => {
      categoriesService.findInHousehold.mockResolvedValueOnce(null);

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
          categoryId: CAT_ID,
        }),
      ).rejects.toThrow(/category in this household/);
    });

    it('rejects creating a transaction on an archived account', async () => {
      accountsService.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(ACC_A),
        isArchived: true,
      });

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
          categoryId: CAT_ID,
        }),
      ).rejects.toThrow(/archived account/);
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });

    it('rejects creating a transaction against an archived category', async () => {
      categoriesService.findInHousehold.mockResolvedValueOnce({
        _id: new Types.ObjectId(CAT_ID),
        isArchived: true,
      });

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
          categoryId: CAT_ID,
        }),
      ).rejects.toThrow(/archived category/);
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });
  });

  describe('update — re-points balances', () => {
    it('adjusts the account by the delta when the amount changes', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );

      await service.update(HOUSEHOLD_ID, TXN_ID, { amountCents: 5000 });

      // reverse old expense (-4200 → +4200), then apply new expense (-5000)
      expect(accountsService.applyBalanceDelta).toHaveBeenNthCalledWith(
        1,
        HOUSEHOLD_ID,
        ACC_A,
        4200,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenNthCalledWith(
        2,
        HOUSEHOLD_ID,
        ACC_A,
        -5000,
      );
    });

    it('moves the effect to the new account when accountId changes', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );

      await service.update(HOUSEHOLD_ID, TXN_ID, { accountId: ACC_C });

      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        4200,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_C,
        -4200,
      );
    });

    it('converts an expense to a transfer, dropping the category', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        type: TransactionType.TRANSFER,
        transferAccountId: ACC_B,
      });

      // old expense reversed on A (+4200); transfer applies A -4200, B +4200
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        4200,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        -4200,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_B,
        4200,
      );
      expect(saved.categoryId).toBeUndefined();
    });
  });

  describe('remove — reverses the effect', () => {
    it('reverses an expense on delete', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );

      await service.remove(HOUSEHOLD_ID, TXN_ID);

      expect(mockModel.deleteOne).toHaveBeenCalledTimes(1);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        4200,
      );
    });

    it('reverses both legs of a transfer on delete', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(
          txnDoc({
            type: TransactionType.TRANSFER,
            amountCents: 10000,
            categoryId: undefined,
            transferAccountId: new Types.ObjectId(ACC_B),
          }),
        ),
      );

      await service.remove(HOUSEHOLD_ID, TXN_ID);

      // reverse source (-10000 → +10000) and destination (+10000 → -10000)
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        10000,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_B,
        -10000,
      );
    });
  });

  // VEG-479: applyBalanceDelta now throws (ConflictException) when the account
  // vanished mid-write. Each user-facing caller must PROPAGATE that — surfacing
  // a failure — rather than swallow it and report a false success. (The
  // scheduler path is covered from the scheduler's side in
  // recurring.service.spec.ts, where the run demotes the occurrence to `failed`.)
  describe('propagates a balance-apply conflict (VEG-479)', () => {
    const conflict = () =>
      accountsService.applyBalanceDelta.mockRejectedValue(
        new ConflictException('account gone'),
      );

    it('create rejects when the balance apply conflicts', async () => {
      conflict();
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 4200,
          type: TransactionType.EXPENSE,
          categoryId: CAT_ID,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      // The rejection genuinely originates at the balance apply, not upstream.
      expect(accountsService.applyBalanceDelta).toHaveBeenCalled();
    });

    it('create rejects when the SECOND leg of a transfer conflicts', async () => {
      // Source leg applies, destination leg's account has vanished → the
      // second applyBalanceDelta throws and must still propagate.
      accountsService.applyBalanceDelta
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ConflictException('destination gone'));
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 10000,
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_B,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledTimes(2);
    });

    it('update rejects when the balance apply conflicts', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );
      conflict();
      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { amountCents: 5000 }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalled();
    });

    it('remove rejects when the balance reversal conflicts', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(txnDoc({ amountCents: 4200 })),
      );
      conflict();
      await expect(service.remove(HOUSEHOLD_ID, TXN_ID)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalled();
    });

    it('importTransactions rejects when the batch balance apply conflicts', async () => {
      conflict();
      await expect(
        service.importTransactions(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          mapping: { date: 'Date', amount: 'Amount' },
          rows: [{ Date: '2026-06-01', Amount: '-42.00' }],
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalled();
    });
  });

  describe('findOne — scoping', () => {
    it('returns the transaction when it belongs to the household', async () => {
      const doc = txnDoc();
      mockModel.findById.mockReturnValue(createChainable(doc));
      const result = await service.findOne(HOUSEHOLD_ID, TXN_ID);
      expect(result).toBe(doc);
    });

    it('throws NotFound for a malformed id without querying', async () => {
      await expect(service.findOne(HOUSEHOLD_ID, 'nope')).rejects.toThrow(
        NotFoundException,
      );
      expect(mockModel.findById).not.toHaveBeenCalled();
    });

    it("throws NotFound for another household's transaction", async () => {
      mockModel.findById.mockReturnValue(
        createChainable(
          txnDoc({ householdId: new Types.ObjectId(OTHER_HOUSEHOLD_ID) }),
        ),
      );
      await expect(service.findOne(HOUSEHOLD_ID, TXN_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('findAll — filters & pagination', () => {
    it('builds a household-scoped filter with the supplied criteria', async () => {
      mockModel.countDocuments.mockReturnValue(createChainable(1));
      mockModel.find.mockReturnValue(createChainable([txnDoc()]));

      const res = await service.findAll(HOUSEHOLD_ID, {
        accountId: ACC_A,
        type: TransactionType.EXPENSE,
        cleared: false,
        dateFrom: '2026-06-01',
        dateTo: '2026-06-30',
        page: 1,
        limit: 20,
      });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter.householdId.toString()).toBe(HOUSEHOLD_ID);
      expect(filter.accountId.toString()).toBe(ACC_A);
      expect(filter.type).toBe(TransactionType.EXPENSE);
      expect(filter.cleared).toBe(false);
      expect(filter.date.$gte).toBeInstanceOf(Date);
      expect(filter.date.$lt).toBeInstanceOf(Date);
      expect(res.meta.total).toBe(1);
    });

    it('treats a date-only dateTo as the whole UTC day, ending before the next midnight', async () => {
      await service.findAll(HOUSEHOLD_ID, {
        dateFrom: '2026-02-01',
        dateTo: '2026-02-28',
      });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter.date).toEqual({
        $gte: new Date('2026-02-01T00:00:00.000Z'),
        $lt: new Date('2026-03-01T00:00:00.000Z'),
      });
    });

    it('keeps a dateTo with a time as an inclusive bound at that instant', async () => {
      await service.findAll(HOUSEHOLD_ID, {
        dateTo: '2026-02-28T12:30:00.000Z',
      });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter.date).toEqual({
        $lte: new Date('2026-02-28T12:30:00.000Z'),
      });
    });

    it('computes pagination metadata for a multi-page result', async () => {
      mockModel.countDocuments.mockReturnValue(createChainable(5));
      const chain = createChainable([]);
      mockModel.find.mockReturnValue(chain);

      const res = await service.findAll(HOUSEHOLD_ID, { page: 1, limit: 2 });

      expect(res.meta).toMatchObject({
        total: 5,
        totalPages: 3,
        hasNextPage: true,
      });
      expect(chain.skip).toHaveBeenCalledWith(0);
      expect(chain.limit).toHaveBeenCalledWith(2);
    });

    it('returns everything without skip/limit when limit is 0', async () => {
      mockModel.countDocuments.mockReturnValue(createChainable(5));
      const chain = createChainable([]);
      mockModel.find.mockReturnValue(chain);

      const res = await service.findAll(HOUSEHOLD_ID, { limit: 0 });

      expect(res.meta.hasNextPage).toBe(false);
      expect(chain.skip).not.toHaveBeenCalled();
      expect(chain.limit).not.toHaveBeenCalled();
    });
  });

  describe('exportCsv', () => {
    async function collect(
      query: Parameters<TransactionsService['exportCsv']>[1] = {},
    ): Promise<string[]> {
      const chunks: string[] = [];
      for await (const chunk of await service.exportCsv(HOUSEHOLD_ID, query)) {
        chunks.push(chunk);
      }
      return chunks;
    }

    it('yields only the header when no rows match', async () => {
      expect(await collect()).toEqual([`${CSV_EXPORT_HEADER}\r\n`]);
    });

    it('scopes the filter to the household when no other filter is sent', async () => {
      await collect();

      expect(mockModel.find).toHaveBeenCalledTimes(1);
      expect(mockModel.find.mock.calls[0][0]).toEqual({
        householdId: new Types.ObjectId(HOUSEHOLD_ID),
      });
    });

    it.each([['none'], ['any'], [LABEL_ID]])(
      'builds the same filter as findAll with every filter set and labelId %s',
      async (labelId) => {
        const query = {
          accountId: ACC_A,
          categoryId: CAT_ID,
          recurringId: TXN_ID,
          labelId,
          type: TransactionType.EXPENSE,
          cleared: false,
          dateFrom: '2026-01-01',
          dateTo: '2026-12-31',
        };
        await service.findAll(HOUSEHOLD_ID, query);
        await collect(query);

        const [listFilter, exportFilter] = mockModel.find.mock.calls.map(
          (call: unknown[]) => call[0],
        );
        expect(exportFilter).toEqual(listFilter);
        expect(Object.keys(exportFilter).sort()).toEqual([
          'accountId',
          'categoryId',
          'cleared',
          'date',
          'householdId',
          'labelId',
          'recurringId',
          'type',
        ]);
        expect(exportFilter.householdId.toString()).toBe(HOUSEHOLD_ID);
      },
    );

    it('reads lean rows oldest first through a cursor, with no paging', async () => {
      const chain = createChainable([]);
      mockModel.find.mockReturnValue(chain);

      await collect();

      expect(chain.sort).toHaveBeenCalledWith({ date: 1, _id: 1 });
      expect(chain.lean).toHaveBeenCalledTimes(1);
      expect(chain.cursor).toHaveBeenCalledTimes(1);
      expect(chain.skip).not.toHaveBeenCalled();
      expect(chain.limit).not.toHaveBeenCalled();
      expect(mockModel.countDocuments).not.toHaveBeenCalled();
    });

    it('names archived categories, labels and accounts, loading each list once', async () => {
      categoriesService.listCategories.mockResolvedValue([
        { _id: new Types.ObjectId(CAT_ID), name: 'Old category' },
      ]);
      labelsService.list.mockResolvedValue([
        { _id: new Types.ObjectId(LABEL_ID), name: 'Old label' },
      ]);
      accountsService.findAll.mockResolvedValue([
        { _id: new Types.ObjectId(ACC_A), name: 'Old account' },
      ]);
      const row = txnDoc({
        labelId: new Types.ObjectId(LABEL_ID),
        payee: 'Store',
      });
      mockModel.find.mockReturnValue(createChainable([row, row]));

      const line =
        '2026-06-01,Store,Old category,-42.00,Old label,,,,Old account\r\n';
      expect(await collect()).toEqual([`${CSV_EXPORT_HEADER}\r\n`, line, line]);
      // The true asks each service to include archived entries.
      for (const load of [
        categoriesService.listCategories,
        labelsService.list,
        accountsService.findAll,
      ]) {
        expect(load).toHaveBeenCalledTimes(1);
        expect(load).toHaveBeenCalledWith(HOUSEHOLD_ID, true);
      }
    });

    it('rejects before returning any chunks when a name lookup fails', async () => {
      labelsService.list.mockRejectedValue(new Error('db down'));

      await expect(service.exportCsv(HOUSEHOLD_ID, {})).rejects.toThrow(
        'db down',
      );
      expect(mockModel.find).not.toHaveBeenCalled();
    });

    describe('closing the cursor', () => {
      it('closes it after the last row', async () => {
        const chain = createChainable([txnDoc()]);
        mockModel.find.mockReturnValue(chain);

        await collect();

        expect(chain.closeCursor).toHaveBeenCalledTimes(1);
      });

      it('closes it when the reader stops early', async () => {
        const chain = createChainable([txnDoc(), txnDoc()]);
        mockModel.find.mockReturnValue(chain);

        const chunks = await service.exportCsv(HOUSEHOLD_ID, {});
        await chunks.next(); // the header
        await chunks.next(); // the first row
        expect(chain.closeCursor).not.toHaveBeenCalled();
        await chunks.return(undefined);

        expect(chain.closeCursor).toHaveBeenCalledTimes(1);
      });

      it('closes it when a read fails, and reports the read error', async () => {
        const chain = createChainable([]);
        chain.closeCursor.mockRejectedValue(new Error('close failed'));
        chain.cursor.mockReturnValue({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error('cursor lost')),
          }),
          close: chain.closeCursor,
        });
        mockModel.find.mockReturnValue(chain);
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);

        await expect(collect()).rejects.toThrow('cursor lost');

        expect(chain.closeCursor).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ householdId: HOUSEHOLD_ID }),
          expect.any(String),
        );
        warn.mockRestore();
      });
    });
  });

  describe('importTransactions', () => {
    const mapping = {
      date: 'Date',
      amount: 'Amount',
      payee: 'Payee',
      category: 'Category',
    };
    const importDto = (rows: Record<string, string>[]) => ({
      accountId: ACC_A,
      mapping,
      rows,
    });

    it('imports rows, deriving type from amount sign, and adjusts the balance once', async () => {
      const result = await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([
          {
            Date: '2026-06-01',
            Amount: '-42.00',
            Payee: 'Store',
            Category: 'Groceries',
          },
          {
            Date: '2026-06-02',
            Amount: '1,000.00',
            Payee: 'Job',
            Category: '',
          },
        ]),
      );

      expect(result.imported).toBe(2);
      expect(result.skipped).toBe(0);
      expect(result.errors).toEqual([]);

      const inserted = mockModel.insertMany.mock.calls[0][0];
      expect(inserted[0]).toMatchObject({
        type: TransactionType.EXPENSE,
        amountCents: 4200,
      });
      expect(inserted[1]).toMatchObject({
        type: TransactionType.INCOME,
        amountCents: 100000,
      });
      // net delta: -4200 (expense) + 100000 (income) = 95800, applied once
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledTimes(1);
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        95800,
      );
    });

    it('maps a category by name and falls back to the default otherwise', async () => {
      const groceriesId = new Types.ObjectId();
      const fallbackId = new Types.ObjectId();
      categoriesService.resolveImportCategories.mockResolvedValueOnce({
        byName: new Map([['groceries', groceriesId]]),
        fallbackId,
      });

      await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([
          {
            Date: '2026-06-01',
            Amount: '-10',
            Payee: 'A',
            Category: 'Groceries',
          },
          { Date: '2026-06-02', Amount: '-20', Payee: 'B', Category: 'Nope' },
        ]),
      );

      const inserted = mockModel.insertMany.mock.calls[0][0];
      // matched row uses the by-name id; unmatched row uses the fallback id
      expect(inserted[0].categoryId).toBe(groceriesId);
      expect(inserted[1].categoryId).toBe(fallbackId);
    });

    it('reports distinct errors for unparseable/zero amount and bad date', async () => {
      const result = await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([
          { Date: '2026-06-01', Amount: 'abc', Payee: 'A', Category: '' },
          { Date: '2026-06-02', Amount: '0.00', Payee: 'B', Category: '' },
          { Date: 'not-a-date', Amount: '-10', Payee: 'C', Category: '' },
          { Date: '2026-06-03', Amount: '-30', Payee: 'D', Category: '' },
        ]),
      );

      expect(result.imported).toBe(1);
      expect(result.errors).toEqual([
        { row: 0, message: 'Unparseable amount' },
        { row: 1, message: 'Zero amount' },
        { row: 2, message: 'Unparseable date' },
      ]);
    });

    it('skips rows that duplicate an existing transaction', async () => {
      // The pre-fetch returns an existing transaction whose dedupe key matches
      // the imported row.
      mockModel.find.mockReturnValue(
        createChainable([
          {
            date: new Date('2026-06-01'),
            amountCents: 4200,
            type: TransactionType.EXPENSE,
            payee: 'Store',
          },
        ]),
      );

      const result = await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([
          { Date: '2026-06-01', Amount: '-42', Payee: 'Store', Category: '' },
        ]),
      );

      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(1);
      expect(mockModel.insertMany).not.toHaveBeenCalled();
    });

    it('is a clean no-op when every row errors', async () => {
      const result = await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([{ Date: 'bad', Amount: 'bad', Payee: 'A', Category: '' }]),
      );

      expect(result.imported).toBe(0);
      expect(mockModel.insertMany).not.toHaveBeenCalled();
      // balance still "applied" once with a zero delta (no-op inside the service)
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        0,
      );
    });

    it('skips a duplicate within the same batch', async () => {
      const result = await service.importTransactions(
        HOUSEHOLD_ID,
        MEMBER_ID,
        importDto([
          { Date: '2026-06-01', Amount: '-42', Payee: 'Store', Category: '' },
          { Date: '2026-06-01', Amount: '-42', Payee: 'Store', Category: '' },
        ]),
      );

      expect(result.imported).toBe(1);
      expect(result.skipped).toBe(1);
    });

    it('rejects importing into an archived account', async () => {
      accountsService.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(ACC_A),
        isArchived: true,
      });

      await expect(
        service.importTransactions(
          HOUSEHOLD_ID,
          MEMBER_ID,
          importDto([
            { Date: '2026-06-01', Amount: '-42', Payee: 'A', Category: '' },
          ]),
        ),
      ).rejects.toThrow(/archived account/);
    });

    it("rejects importing into another household's account (400)", async () => {
      accountsService.findOne.mockRejectedValueOnce(new NotFoundException());

      await expect(
        service.importTransactions(
          HOUSEHOLD_ID,
          MEMBER_ID,
          importDto([
            { Date: '2026-06-01', Amount: '-42', Payee: 'A', Category: '' },
          ]),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('update — allows archived accounts (corrections)', () => {
    it('does not block an update when the account is archived', async () => {
      mockModel.findById.mockReturnValue(createChainable(txnDoc()));
      accountsService.findOne.mockResolvedValue({
        _id: new Types.ObjectId(ACC_A),
        isArchived: true,
      });

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { amountCents: 5000 }),
      ).resolves.toBeDefined();
    });

    it('does not block an update when the category is archived', async () => {
      mockModel.findById.mockReturnValue(createChainable(txnDoc()));
      categoriesService.findInHousehold.mockResolvedValue({
        _id: new Types.ObjectId(CAT_ID),
        isArchived: true,
      });

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { amountCents: 5000 }),
      ).resolves.toBeDefined();
    });

    it('rejects re-pointing a transaction onto an archived category', async () => {
      const ARCHIVED_CAT = '507f191e810c19729de860d9';
      mockModel.findById.mockReturnValue(createChainable(txnDoc()));
      categoriesService.findInHousehold.mockResolvedValue({
        _id: new Types.ObjectId(ARCHIVED_CAT),
        isArchived: true,
      });

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { categoryId: ARCHIVED_CAT }),
      ).rejects.toThrow(/archived category/);
    });
  });

  describe('materializeRecurring (VEG-467)', () => {
    const REC_ID = '507f191e810c19729de860c9';

    const input = (overrides: Record<string, any> = {}) => ({
      recurringId: REC_ID,
      accountId: ACC_A,
      categoryId: CAT_ID,
      memberId: MEMBER_ID,
      type: TransactionType.EXPENSE as
        | TransactionType.EXPENSE
        | TransactionType.INCOME,
      amountCents: 1999,
      date: new Date('2026-08-01T00:00:00Z'),
      payee: 'Netflix',
      tags: [],
      ...overrides,
    });

    // Duplicate-key error shaped the way the driver reports a violation of the
    // { recurringId, date } partial unique index.
    const dupKeyError = (keyPattern: Record<string, number>) =>
      Object.assign(new Error('E11000 duplicate key error'), {
        code: 11000,
        keyPattern,
      });

    it('persists the ledger row with recurringId linking back to the schedule', async () => {
      await service.materializeRecurring(HOUSEHOLD_ID, input());

      const doc = mockModel.mock.calls[0][0];
      expect(doc.recurringId).toEqual(new Types.ObjectId(REC_ID));
      expect(doc.householdId).toEqual(new Types.ObjectId(HOUSEHOLD_ID));
      expect(doc.accountId).toEqual(new Types.ObjectId(ACC_A));
      expect(doc.categoryId).toEqual(new Types.ObjectId(CAT_ID));
      expect(doc.type).toBe(TransactionType.EXPENSE);
      expect(doc.amountCents).toBe(1999);
      expect(doc.payee).toBe('Netflix');
      expect(txnSave).toHaveBeenCalledTimes(1);
    });

    it('carries memberId through for attribution', async () => {
      await service.materializeRecurring(HOUSEHOLD_ID, input());
      expect(mockModel.mock.calls[0][0].memberId).toEqual(
        new Types.ObjectId(MEMBER_ID),
      );
    });

    it('omits memberId when the schedule has none', async () => {
      await service.materializeRecurring(
        HOUSEHOLD_ID,
        input({ memberId: undefined }),
      );
      expect(mockModel.mock.calls[0][0].memberId).toBeUndefined();
    });

    // The unique index is keyed on the exact date instant. A schedule whose
    // nextDate carries a time-of-day would otherwise produce a different key
    // for the same calendar day, and a retry would insert a SECOND row —
    // silently defeating the index.
    it('normalizes date to UTC midnight so the dedupe key is per calendar day', async () => {
      await service.materializeRecurring(
        HOUSEHOLD_ID,
        input({ date: new Date('2026-08-01T14:30:00Z') }),
      );
      expect(mockModel.mock.calls[0][0].date.toISOString()).toBe(
        '2026-08-01T00:00:00.000Z',
      );
    });

    it('expense decreases the account balance by the amount', async () => {
      await service.materializeRecurring(HOUSEHOLD_ID, input());
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        -1999,
      );
    });

    it('income increases the account balance by the amount', async () => {
      await service.materializeRecurring(
        HOUSEHOLD_ID,
        input({ type: TransactionType.INCOME, amountCents: 250000 }),
      );
      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        250000,
      );
    });

    it('reports materialized on the happy path', async () => {
      const result = await service.materializeRecurring(HOUSEHOLD_ID, input());
      expect(result).toMatchObject({ materialized: true, duplicate: false });
    });

    describe('when the occurrence was already materialized', () => {
      beforeEach(() => {
        txnSave.mockRejectedValue(dupKeyError({ recurringId: 1, date: 1 }));
      });

      it('reports a duplicate instead of throwing', async () => {
        const result = await service.materializeRecurring(
          HOUSEHOLD_ID,
          input(),
        );
        expect(result).toMatchObject({ materialized: false, duplicate: true });
      });

      // The whole point of insert-first ordering: a retry must not re-apply a
      // balance delta that the crashed run may already have applied.
      it('does NOT apply a balance delta', async () => {
        await service.materializeRecurring(HOUSEHOLD_ID, input());
        expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
      });

      // Nothing records whether the earlier run's $inc landed, so this may be
      // a permanently short balance — it must not read as routine.
      it('logs at error with the amount at risk, not a routine warning', async () => {
        const error = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        const warn = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);

        await service.materializeRecurring(HOUSEHOLD_ID, input());

        expect(error).toHaveBeenCalledWith(
          expect.objectContaining({ accountId: ACC_A, amountCents: 1999 }),
          expect.stringContaining('re-derived from the ledger'),
        );
        expect(warn).not.toHaveBeenCalled();
      });
    });

    // A duplicate-key error from some OTHER unique index is a real failure and
    // must not be silently swallowed as "already materialized".
    it('rethrows a duplicate-key error from a different index', async () => {
      txnSave.mockRejectedValue(dupKeyError({ somethingElse: 1 }));
      await expect(
        service.materializeRecurring(HOUSEHOLD_ID, input()),
      ).rejects.toThrow(/duplicate key/);
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });

    // A future index that merely MENTIONS recurringId is not the dedupe index.
    // Treating its violation as "already materialized" would silently skip a
    // balance apply for a write that never landed.
    it('rethrows a duplicate-key error from a wider index mentioning recurringId', async () => {
      txnSave.mockRejectedValue(
        dupKeyError({ householdId: 1, recurringId: 1, externalRef: 1 }),
      );
      await expect(
        service.materializeRecurring(HOUSEHOLD_ID, input()),
      ).rejects.toThrow(/duplicate key/);
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });

    it('rethrows a duplicate-key error carrying no keyPattern at all', async () => {
      txnSave.mockRejectedValue(
        Object.assign(new Error('E11000 duplicate key error'), { code: 11000 }),
      );
      await expect(
        service.materializeRecurring(HOUSEHOLD_ID, input()),
      ).rejects.toThrow(/duplicate key/);
    });

    it('rethrows non-duplicate write errors', async () => {
      txnSave.mockRejectedValue(new Error('connection reset'));
      await expect(
        service.materializeRecurring(HOUSEHOLD_ID, input()),
      ).rejects.toThrow('connection reset');
    });

    // The ledger-is-truth / balance-is-cache contract, pinned. The row must
    // survive a failed balance apply — it is the artifact reconciliation would
    // rebuild the cached balance FROM. Rethrowing is what demotes the
    // occurrence to `failed` and stops the scheduler advancing past it.
    describe('when the balance apply fails after the row is written', () => {
      beforeEach(() => {
        accountsService.applyBalanceDelta.mockRejectedValue(
          new Error('balance write failed'),
        );
      });

      // Rethrowing is what demotes the occurrence to `failed` upstream and
      // stops the scheduler advancing past it — asserted from the scheduler's
      // side in recurring.service.spec.ts, where the summary is observable.
      it('still persists the transaction, then rethrows', async () => {
        await expect(
          service.materializeRecurring(HOUSEHOLD_ID, input()),
        ).rejects.toThrow('balance write failed');
        // Written before the balance was touched — not rolled back.
        expect(txnSave).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('aggregateMonthlyActualsByCategory', () => {
    const start = new Date('2026-06-01T00:00:00.000Z');
    const end = new Date('2026-07-01T00:00:00.000Z');
    const CAT_EXP = '507f191e810c19729de86011';
    const CAT_INC = '507f191e810c19729de86022';

    it('scopes the match to the household, the date range, and non-transfer types', async () => {
      await service.aggregateMonthlyActualsByCategory(HOUSEHOLD_ID, start, end);

      const pipeline = mockModel.aggregate.mock.calls[0][0];
      expect(pipeline[0].$match).toEqual({
        householdId: new Types.ObjectId(HOUSEHOLD_ID),
        type: { $in: [TransactionType.INCOME, TransactionType.EXPENSE] },
        date: { $gte: start, $lt: end },
      });
      // Grouped by (categoryId, type) so income vs expense stay distinct.
      expect(pipeline[1].$group._id).toEqual({
        categoryId: '$categoryId',
        type: '$type',
      });
    });

    it('returns one stringified row per (category, type) with summed cents', async () => {
      mockModel.aggregate.mockReturnValue(
        createChainable([
          {
            _id: {
              categoryId: new Types.ObjectId(CAT_EXP),
              type: TransactionType.EXPENSE,
            },
            totalCents: 8400,
          },
          {
            _id: {
              categoryId: new Types.ObjectId(CAT_INC),
              type: TransactionType.INCOME,
            },
            totalCents: 310000,
          },
        ]),
      );

      const result = await service.aggregateMonthlyActualsByCategory(
        HOUSEHOLD_ID,
        start,
        end,
      );

      expect(result).toEqual([
        {
          categoryId: CAT_EXP,
          type: TransactionType.EXPENSE,
          totalCents: 8400,
        },
        {
          categoryId: CAT_INC,
          type: TransactionType.INCOME,
          totalCents: 310000,
        },
      ]);
    });

    it('returns an empty array when no transactions match the month', async () => {
      mockModel.aggregate.mockReturnValue(createChainable([]));

      const result = await service.aggregateMonthlyActualsByCategory(
        HOUSEHOLD_ID,
        start,
        end,
      );

      expect(result).toEqual([]);
    });

    it('returns rows with a null categoryId as null and warns with the count', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      mockModel.aggregate.mockReturnValue(
        createChainable([
          {
            _id: { categoryId: null, type: TransactionType.EXPENSE },
            totalCents: 999,
          },
          {
            _id: {
              categoryId: new Types.ObjectId(CAT_EXP),
              type: TransactionType.EXPENSE,
            },
            totalCents: 100,
          },
        ]),
      );

      const result = await service.aggregateMonthlyActualsByCategory(
        HOUSEHOLD_ID,
        start,
        end,
      );

      expect(result).toEqual([
        { categoryId: null, type: TransactionType.EXPENSE, totalCents: 999 },
        { categoryId: CAT_EXP, type: TransactionType.EXPENSE, totalCents: 100 },
      ]);
      expect(warn).toHaveBeenCalledWith(
        { householdId: HOUSEHOLD_ID, count: 1 },
        'Found income/expense transactions with no categoryId',
      );
      warn.mockRestore();
    });

    it('adds an extra match condition to the household, type and date match', async () => {
      const extra = { labelId: null };

      await service.aggregateMonthlyActualsByCategory(
        HOUSEHOLD_ID,
        start,
        end,
        extra,
      );

      const pipeline = mockModel.aggregate.mock.calls[0][0];
      expect(pipeline[0].$match).toEqual({
        householdId: new Types.ObjectId(HOUSEHOLD_ID),
        type: { $in: [TransactionType.INCOME, TransactionType.EXPENSE] },
        date: { $gte: start, $lt: end },
        labelId: null,
      });
    });
  });

  describe('sumLedgerDeltasByAccount', () => {
    // Pull a stage out of the built pipeline by its top-level operator key.
    function stage(pipeline: any[], op: string): any {
      return pipeline.find((s) => Object.prototype.hasOwnProperty.call(s, op));
    }

    it('encodes the same signed arithmetic as balanceDeltas for all three types', async () => {
      mockModel.aggregate.mockReturnValue(createChainable([]));

      await service.sumLedgerDeltasByAccount(HOUSEHOLD_ID);

      const pipeline = mockModel.aggregate.mock.calls[0][0];

      // Household scoping.
      expect(stage(pipeline, '$match').$match.householdId.toString()).toBe(
        HOUSEHOLD_ID,
      );

      // Source-leg signs: income +amount, expense/transfer −amount.
      const branches = stage(pipeline, '$project').$project.delta.$switch
        .branches;
      const byType = (t: string) =>
        branches.find((b: any) => b.case.$eq[1] === t).then;
      expect(byType(TransactionType.INCOME)).toBe('$amountCents');
      expect(byType(TransactionType.EXPENSE)).toEqual({
        $multiply: ['$amountCents', -1],
      });
      expect(byType(TransactionType.TRANSFER)).toEqual({
        $multiply: ['$amountCents', -1],
      });

      // Destination leg: transfers add +amount to transferAccountId.
      const union = stage(pipeline, '$unionWith').$unionWith;
      expect(union.pipeline[0].$match.householdId.toString()).toBe(
        HOUSEHOLD_ID,
      );
      expect(union.pipeline[0].$match.type).toBe(TransactionType.TRANSFER);
      // Guard against a destination-less transfer grouping under _id: null.
      expect(union.pipeline[0].$match.transferAccountId).toEqual({ $ne: null });
      expect(union.pipeline[1].$project).toEqual({
        account: '$transferAccountId',
        delta: '$amountCents',
      });

      // Final grouping sums the signed deltas per account.
      expect(stage(pipeline, '$group').$group).toEqual({
        _id: '$account',
        deltaCents: { $sum: '$delta' },
      });
    });

    it('folds the aggregation rows into an account-keyed map', async () => {
      mockModel.aggregate.mockReturnValue(
        createChainable([
          { _id: new Types.ObjectId(ACC_A), deltaCents: 4200 },
          { _id: new Types.ObjectId(ACC_B), deltaCents: -1500 },
        ]),
      );

      const deltas = await service.sumLedgerDeltasByAccount(HOUSEHOLD_ID);

      expect(deltas.get(ACC_A)).toBe(4200);
      expect(deltas.get(ACC_B)).toBe(-1500);
      expect(deltas.size).toBe(2);
    });

    it('omits the household filter when scanning every household', async () => {
      mockModel.aggregate.mockReturnValue(createChainable([]));

      await service.sumLedgerDeltasByAccount();

      const pipeline = mockModel.aggregate.mock.calls[0][0];
      expect(stage(pipeline, '$match').$match).toEqual({});
    });
  });

  describe('sumLedgerDeltasByAccountAndMonth', () => {
    const BEFORE = new Date('2026-07-01T00:00:00.000Z');

    function stage(pipeline: any[], op: string): any {
      return pipeline.find((s) => Object.prototype.hasOwnProperty.call(s, op));
    }

    async function builtPipeline(): Promise<any[]> {
      mockModel.aggregate.mockReturnValue(createChainable([]));
      await service.sumLedgerDeltasByAccountAndMonth(HOUSEHOLD_ID, BEFORE);
      return mockModel.aggregate.mock.calls[0][0];
    }

    it('puts a transfer at -amount on the source month and +amount on the destination month', async () => {
      const pipeline = await builtPipeline();

      // Source leg: the transfer branch negates the amount at accountId and
      // carries the date through for the month group.
      const project = stage(pipeline, '$project').$project;
      expect(project.account).toBe('$accountId');
      expect(project.date).toBe('$date');
      const transfer = project.delta.$switch.branches.find(
        (b: any) => b.case.$eq[1] === TransactionType.TRANSFER,
      );
      expect(transfer.then).toEqual({ $multiply: ['$amountCents', -1] });

      // Destination leg: +amount at transferAccountId, same date.
      const union = stage(pipeline, '$unionWith').$unionWith;
      expect(union.pipeline[0].$match.type).toBe(TransactionType.TRANSFER);
      expect(union.pipeline[1].$project).toEqual({
        account: '$transferAccountId',
        delta: '$amountCents',
        date: '$date',
      });

      // Both legs group by account and UTC month of the transaction date.
      expect(stage(pipeline, '$group').$group).toEqual({
        _id: {
          account: '$account',
          month: {
            $dateToString: { format: '%Y-%m', date: '$date', timezone: 'UTC' },
          },
        },
        deltaCents: { $sum: '$delta' },
      });

      // The two legs of a March transfer fold into opposite-signed entries.
      mockModel.aggregate.mockReturnValue(
        createChainable([
          {
            _id: { account: new Types.ObjectId(ACC_A), month: '2026-03' },
            deltaCents: -30000,
          },
          {
            _id: { account: new Types.ObjectId(ACC_B), month: '2026-03' },
            deltaCents: 30000,
          },
        ]),
      );
      const deltas = await service.sumLedgerDeltasByAccountAndMonth(
        HOUSEHOLD_ID,
        BEFORE,
      );
      expect(deltas.get(ACC_A)?.get('2026-03')).toBe(-30000);
      expect(deltas.get(ACC_B)?.get('2026-03')).toBe(30000);
    });

    it('signs income +amount and expense -amount', async () => {
      const pipeline = await builtPipeline();
      const branches = stage(pipeline, '$project').$project.delta.$switch
        .branches;
      const byType = (t: string) =>
        branches.find((b: any) => b.case.$eq[1] === t).then;
      expect(byType(TransactionType.INCOME)).toBe('$amountCents');
      expect(byType(TransactionType.EXPENSE)).toEqual({
        $multiply: ['$amountCents', -1],
      });
    });

    it('limits both match stages to this household and dates before the cutoff', async () => {
      const pipeline = await builtPipeline();

      const base = stage(pipeline, '$match').$match;
      expect(base.householdId.toString()).toBe(HOUSEHOLD_ID);
      expect(base.date).toEqual({ $lt: BEFORE });

      const unionMatch = stage(pipeline, '$unionWith').$unionWith.pipeline[0]
        .$match;
      expect(unionMatch.householdId.toString()).toBe(HOUSEHOLD_ID);
      expect(unionMatch.date).toEqual({ $lt: BEFORE });
      expect(unionMatch.transferAccountId).toEqual({ $ne: null });
    });

    it('nests rows by account then month', async () => {
      mockModel.aggregate.mockReturnValue(
        createChainable([
          {
            _id: { account: new Types.ObjectId(ACC_A), month: '2026-01' },
            deltaCents: 5000,
          },
          {
            _id: { account: new Types.ObjectId(ACC_A), month: '2026-02' },
            deltaCents: -1200,
          },
          {
            _id: { account: new Types.ObjectId(ACC_C), month: '2026-02' },
            deltaCents: 700,
          },
        ]),
      );

      const deltas = await service.sumLedgerDeltasByAccountAndMonth(
        HOUSEHOLD_ID,
        BEFORE,
      );

      expect(deltas.size).toBe(2);
      expect([...deltas.get(ACC_A)!.entries()]).toEqual([
        ['2026-01', 5000],
        ['2026-02', -1200],
      ]);
      expect([...deltas.get(ACC_C)!.entries()]).toEqual([['2026-02', 700]]);
    });

    it('warns and skips rows with a null account id', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      mockModel.aggregate.mockReturnValue(
        createChainable([
          { _id: { account: null, month: '2026-02' }, deltaCents: 999 },
          {
            _id: { account: new Types.ObjectId(ACC_A), month: '2026-02' },
            deltaCents: 100,
          },
        ]),
      );

      const deltas = await service.sumLedgerDeltasByAccountAndMonth(
        HOUSEHOLD_ID,
        BEFORE,
      );

      expect(deltas.size).toBe(1);
      expect(deltas.get(ACC_A)?.get('2026-02')).toBe(100);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ householdId: HOUSEHOLD_ID }),
        expect.stringMatching(/null account id/),
      );
    });

    it('adds an extra match condition to both the source and the transfer destination legs', async () => {
      const labelIds = [new Types.ObjectId(LABEL_ID)];
      mockModel.aggregate.mockReturnValue(createChainable([]));

      await service.sumLedgerDeltasByAccountAndMonth(HOUSEHOLD_ID, BEFORE, {
        labelId: { $in: labelIds },
      });

      const pipeline = mockModel.aggregate.mock.calls[0][0];
      expect(stage(pipeline, '$match').$match).toEqual({
        householdId: new Types.ObjectId(HOUSEHOLD_ID),
        date: { $lt: BEFORE },
        labelId: { $in: labelIds },
      });
      expect(
        stage(pipeline, '$unionWith').$unionWith.pipeline[0].$match,
      ).toEqual({
        householdId: new Types.ObjectId(HOUSEHOLD_ID),
        date: { $lt: BEFORE },
        labelId: { $in: labelIds },
        type: TransactionType.TRANSFER,
        transferAccountId: { $ne: null },
      });
    });
  });

  describe('labels (VEG-697)', () => {
    const expense = {
      accountId: ACC_A,
      date: '2026-06-17',
      amountCents: 4200,
      type: TransactionType.EXPENSE,
      categoryId: CAT_ID,
    };

    it('create persists a label from the household', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...expense,
        labelId: LABEL_ID,
      });

      expect(labelsService.assertAssignable).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        LABEL_ID,
      );
      expect(mockModel.mock.calls[0][0].labelId).toEqual(
        new Types.ObjectId(LABEL_ID),
      );
    });

    it('create leaves labelId unset when no label is sent', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, expense);

      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
      expect(mockModel.mock.calls[0][0].labelId).toBeUndefined();
    });

    it('create treats an explicit null label as personal', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...expense,
        labelId: null,
      });

      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
      expect(mockModel.mock.calls[0][0].labelId).toBeUndefined();
    });

    it('create rejects a label from another household with 400', async () => {
      labelsService.assertAssignable.mockRejectedValue(
        new BadRequestException(
          'labelId does not reference a label in this household',
        ),
      );

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...expense,
          labelId: LABEL_ID,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'labelId does not reference a label in this household',
        ),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects an archived label with 400', async () => {
      labelsService.assertAssignable.mockRejectedValue(
        new BadRequestException('Cannot assign an archived label'),
      );

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...expense,
          labelId: LABEL_ID,
        }),
      ).rejects.toThrow(
        new BadRequestException('Cannot assign an archived label'),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects a label on a transfer with 400', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-06-17',
          amountCents: 10000,
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_B,
          labelId: LABEL_ID,
        }),
      ).rejects.toThrow(
        new BadRequestException('A transfer cannot carry a label'),
      );
      expect(txnSave).not.toHaveBeenCalled();
      expect(accountsService.applyBalanceDelta).not.toHaveBeenCalled();
    });

    it('update drops the stored label when a patch without labelId switches to a transfer', async () => {
      // Same treatment normalize() gives the category: the type switch makes
      // the label irrelevant, so it is cleared rather than rejected.
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        type: TransactionType.TRANSFER,
        transferAccountId: ACC_B,
      });

      expect(saved.labelId).toBeUndefined();
      expect(saved.categoryId).toBeUndefined();
      expect(doc.save).toHaveBeenCalledTimes(1);
      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
    });

    it('update rejects a switch to transfer that explicitly sends a label', async () => {
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, {
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_B,
          labelId: LABEL_ID,
        }),
      ).rejects.toThrow(
        new BadRequestException('A transfer cannot carry a label'),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update rejects sending a label to an existing transfer', async () => {
      const doc = txnDoc({
        type: TransactionType.TRANSFER,
        categoryId: undefined,
        transferAccountId: new Types.ObjectId(ACC_B),
      });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { labelId: LABEL_ID }),
      ).rejects.toThrow(
        new BadRequestException('A transfer cannot carry a label'),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update keeps the label when the patch touches only the amount', async () => {
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        amountCents: 5000,
      });

      expect(saved.labelId).toEqual(new Types.ObjectId(LABEL_ID));
      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
    });

    it('update allows a switch to transfer when the same patch clears the label', async () => {
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        type: TransactionType.TRANSFER,
        transferAccountId: ACC_B,
        labelId: null,
      });

      expect(saved.labelId).toBeUndefined();
      expect(doc.save).toHaveBeenCalledTimes(1);
    });

    it('update with labelId null unsets the label', async () => {
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        labelId: null,
      });

      expect(saved.labelId).toBeUndefined();
      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
    });

    it('update validates and sets a changed label', async () => {
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        labelId: OTHER_LABEL_ID,
      });

      expect(labelsService.assertAssignable).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        OTHER_LABEL_ID,
      );
      expect(saved.labelId).toEqual(new Types.ObjectId(OTHER_LABEL_ID));
    });

    it('update rejects re-pointing onto a foreign label', async () => {
      const doc = txnDoc();
      mockModel.findById.mockReturnValue(createChainable(doc));
      labelsService.assertAssignable.mockRejectedValue(
        new BadRequestException(
          'labelId does not reference a label in this household',
        ),
      );

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { labelId: OTHER_LABEL_ID }),
      ).rejects.toThrow(
        new BadRequestException(
          'labelId does not reference a label in this household',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update keeps an unchanged label without re-validating it', async () => {
      // The label was archived after the transaction was labeled. Edits to
      // other fields, or echoing the same id back, must still work.
      const doc = txnDoc({ labelId: new Types.ObjectId(LABEL_ID) });
      mockModel.findById.mockReturnValue(createChainable(doc));
      labelsService.assertAssignable.mockRejectedValue(
        new BadRequestException('Cannot assign an archived label'),
      );

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        amountCents: 5000,
        labelId: LABEL_ID.toUpperCase(),
      });

      expect(labelsService.assertAssignable).not.toHaveBeenCalled();
      expect(saved.labelId).toEqual(new Types.ObjectId(LABEL_ID));
    });

    it("findAll with labelId 'none' filters on a null labelId", async () => {
      await service.findAll(HOUSEHOLD_ID, { labelId: 'none' });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter).toHaveProperty('labelId', null);
    });

    it("findAll with labelId 'any' filters on a labelId that is not null", async () => {
      await service.findAll(HOUSEHOLD_ID, { labelId: 'any' });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter.labelId).toEqual({ $ne: null });
    });

    it('findAll with a label id filters on that ObjectId', async () => {
      await service.findAll(HOUSEHOLD_ID, { labelId: LABEL_ID });

      const filter = mockModel.find.mock.calls[0][0];
      expect(filter.labelId).toEqual(new Types.ObjectId(LABEL_ID));
      expect(mockModel.countDocuments.mock.calls[0][0]).toBe(filter);
    });

    it('materializeRecurring persists the schedule label', async () => {
      await service.materializeRecurring(HOUSEHOLD_ID, {
        recurringId: '507f191e810c19729de860c9',
        accountId: ACC_A,
        categoryId: CAT_ID,
        type: TransactionType.EXPENSE,
        amountCents: 1999,
        date: new Date('2026-08-01T00:00:00Z'),
        payee: 'Coworking',
        tags: [],
        labelId: LABEL_ID,
      });

      expect(mockModel.mock.calls[0][0].labelId).toEqual(
        new Types.ObjectId(LABEL_ID),
      );
    });

    it('materializeRecurring leaves labelId unset for an unlabeled schedule', async () => {
      await service.materializeRecurring(HOUSEHOLD_ID, {
        recurringId: '507f191e810c19729de860c9',
        accountId: ACC_A,
        categoryId: CAT_ID,
        type: TransactionType.EXPENSE,
        amountCents: 1999,
        date: new Date('2026-08-01T00:00:00Z'),
        payee: 'Netflix',
        tags: [],
      });

      expect(mockModel.mock.calls[0][0].labelId).toBeUndefined();
    });
  });

  describe('reimbursement (VEG-700)', () => {
    const labeledExpense = {
      accountId: ACC_A,
      date: '2026-09-01',
      amountCents: 1200,
      type: TransactionType.EXPENSE,
      categoryId: CAT_ID,
      labelId: LABEL_ID,
    };

    // The income that paid an expense back, as findById returns it.
    function incomeDoc(overrides: Record<string, any> = {}) {
      return txnDoc({
        _id: new Types.ObjectId(INCOME_TXN_ID),
        type: TransactionType.INCOME,
        ...overrides,
      });
    }

    // A labeled expense that already carries a block.
    function blockedDoc(reimbursement: Record<string, any>) {
      return txnDoc({ labelId: new Types.ObjectId(LABEL_ID), reimbursement });
    }

    it('create persists an owed block on a labeled expense', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...labeledExpense,
        reimbursement: { status: ReimbursementStatus.OWED },
      });

      expect(mockModel.mock.calls[0][0].reimbursement).toEqual({
        status: ReimbursementStatus.OWED,
        reimbursedAt: undefined,
        reimbursedByTransactionId: undefined,
      });
      expect(mockModel.findById).not.toHaveBeenCalled();
    });

    it('create leaves the block unset when reimbursement is null', async () => {
      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...labeledExpense,
        reimbursement: null,
      });

      expect(mockModel.mock.calls[0][0].reimbursement).toBeUndefined();
    });

    it('create rejects a block on an expense without a label', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          labelId: undefined,
          reimbursement: { status: ReimbursementStatus.OWED },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Only a labeled expense can be marked reimbursable. Add a label first',
        ),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects a block on a labeled income', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          type: TransactionType.INCOME,
          reimbursement: { status: ReimbursementStatus.OWED },
        }),
      ).rejects.toThrow(
        new BadRequestException('Only an expense can be marked reimbursable'),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects a block on a transfer', async () => {
      // A transfer cannot carry a label, so the label rule fires first.
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          accountId: ACC_A,
          date: '2026-09-01',
          amountCents: 1200,
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_B,
          reimbursement: { status: ReimbursementStatus.OWED },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Only a labeled expense can be marked reimbursable. Add a label first',
        ),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects reimbursed without reimbursedAt', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          reimbursement: { status: ReimbursementStatus.REIMBURSED },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedAt is required when status is reimbursed',
        ),
      );
    });

    it('create rejects owed with reimbursedAt', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          reimbursement: {
            status: ReimbursementStatus.OWED,
            reimbursedAt: '2026-09-15',
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedAt and reimbursedByTransactionId must be absent when status is owed',
        ),
      );
    });

    it('create rejects owed with a link', async () => {
      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          reimbursement: {
            status: ReimbursementStatus.OWED,
            reimbursedByTransactionId: INCOME_TXN_ID,
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedAt and reimbursedByTransactionId must be absent when status is owed',
        ),
      );
      expect(mockModel.findById).not.toHaveBeenCalled();
    });

    it('create rejects a link outside the household with 400', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(
          incomeDoc({ householdId: new Types.ObjectId(OTHER_HOUSEHOLD_ID) }),
        ),
      );

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          reimbursement: {
            status: ReimbursementStatus.REIMBURSED,
            reimbursedAt: '2026-09-15',
            reimbursedByTransactionId: INCOME_TXN_ID,
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedByTransactionId does not reference a transaction in this household',
        ),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create rejects a link to an expense with 400', async () => {
      mockModel.findById.mockReturnValue(
        createChainable(incomeDoc({ type: TransactionType.EXPENSE })),
      );

      await expect(
        service.create(HOUSEHOLD_ID, MEMBER_ID, {
          ...labeledExpense,
          reimbursement: {
            status: ReimbursementStatus.REIMBURSED,
            reimbursedAt: '2026-09-15',
            reimbursedByTransactionId: INCOME_TXN_ID,
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedByTransactionId must reference an income transaction',
        ),
      );
      expect(txnSave).not.toHaveBeenCalled();
    });

    it('create persists a link to an income as an ObjectId with reimbursedAt as a Date', async () => {
      mockModel.findById.mockReturnValue(createChainable(incomeDoc()));

      await service.create(HOUSEHOLD_ID, MEMBER_ID, {
        ...labeledExpense,
        reimbursement: {
          status: ReimbursementStatus.REIMBURSED,
          reimbursedAt: '2026-09-15',
          reimbursedByTransactionId: INCOME_TXN_ID,
        },
      });

      expect(mockModel.findById).toHaveBeenCalledWith(INCOME_TXN_ID);
      expect(mockModel.mock.calls[0][0].reimbursement).toEqual({
        status: ReimbursementStatus.REIMBURSED,
        reimbursedAt: new Date('2026-09-15'),
        reimbursedByTransactionId: new Types.ObjectId(INCOME_TXN_ID),
      });
    });

    it('update rejects removing the label while a block is present', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { labelId: null }),
      ).rejects.toThrow(
        new BadRequestException(
          'Clear the reimbursement before removing the label',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update rejects a switch to transfer while a block is present', async () => {
      // The switch also drops the label, but the type is the change the
      // client made, so the type message applies.
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, {
          type: TransactionType.TRANSFER,
          transferAccountId: ACC_B,
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'Clear the reimbursement before changing the type',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update rejects a switch to income while a block is present', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, { type: TransactionType.INCOME }),
      ).rejects.toThrow(
        new BadRequestException(
          'Clear the reimbursement before changing the type',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update clears the label and the block when the patch sends both as null', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        labelId: null,
        reimbursement: null,
      });

      expect(saved.labelId).toBeUndefined();
      expect(saved.reimbursement).toBeUndefined();
      expect(doc.save).toHaveBeenCalledTimes(1);
    });

    it('update to owed on a reimbursed transaction stores only the status', async () => {
      const doc = blockedDoc({
        status: ReimbursementStatus.REIMBURSED,
        reimbursedAt: new Date('2026-09-15'),
        reimbursedByTransactionId: new Types.ObjectId(INCOME_TXN_ID),
      });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        reimbursement: { status: ReimbursementStatus.OWED },
      });

      expect(saved.reimbursement).toEqual({
        status: ReimbursementStatus.OWED,
        reimbursedAt: undefined,
        reimbursedByTransactionId: undefined,
      });
    });

    it('update links an income and stores reimbursedAt as a Date', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById
        .mockReturnValueOnce(createChainable(doc))
        .mockReturnValueOnce(createChainable(incomeDoc()));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        reimbursement: {
          status: ReimbursementStatus.REIMBURSED,
          reimbursedAt: '2026-09-15',
          reimbursedByTransactionId: INCOME_TXN_ID,
        },
      });

      expect(saved.reimbursement).toEqual({
        status: ReimbursementStatus.REIMBURSED,
        reimbursedAt: new Date('2026-09-15'),
        reimbursedByTransactionId: new Types.ObjectId(INCOME_TXN_ID),
      });
    });

    it('update with reimbursement null clears the block', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        reimbursement: null,
      });

      expect(saved.reimbursement).toBeUndefined();
      expect(saved.labelId).toEqual(new Types.ObjectId(LABEL_ID));
    });

    it('update touching only amountCents keeps the block', async () => {
      const stored = { status: ReimbursementStatus.OWED };
      const doc = blockedDoc(stored);
      mockModel.findById.mockReturnValue(createChainable(doc));

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        amountCents: 5000,
      });

      expect(saved.amountCents).toBe(5000);
      expect(saved.reimbursement).toBe(stored);
    });

    it('update leaves an untouched linked block alone without looking up the link', async () => {
      // A linked row that is no longer an income must not block edits that
      // leave the block out. The stored block is never reassigned.
      const stored = {
        status: ReimbursementStatus.REIMBURSED,
        reimbursedAt: new Date('2026-09-15'),
        reimbursedByTransactionId: new Types.ObjectId(INCOME_TXN_ID),
      };
      const doc = blockedDoc(stored);
      mockModel.findById
        .mockReturnValueOnce(createChainable(doc))
        .mockReturnValueOnce(
          createChainable(incomeDoc({ type: TransactionType.EXPENSE })),
        );

      const saved = await service.update(HOUSEHOLD_ID, TXN_ID, {
        amountCents: 5000,
      });

      expect(mockModel.findById).toHaveBeenCalledTimes(1);
      expect(saved.amountCents).toBe(5000);
      expect(saved.reimbursement).toBe(stored);
    });

    it('update rejects a block that links to the transaction itself', async () => {
      // The stored row is still income when the link is checked, so only the
      // id comparison catches a row that names itself.
      const doc = txnDoc({
        type: TransactionType.INCOME,
        labelId: new Types.ObjectId(LABEL_ID),
      });
      mockModel.findById.mockReturnValue(createChainable(doc));

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, {
          type: TransactionType.EXPENSE,
          reimbursement: {
            status: ReimbursementStatus.REIMBURSED,
            reimbursedAt: '2026-09-15',
            reimbursedByTransactionId: TXN_ID,
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedByTransactionId cannot reference the transaction itself',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('update rejects a resent block that links to an expense', async () => {
      const doc = blockedDoc({ status: ReimbursementStatus.OWED });
      mockModel.findById
        .mockReturnValueOnce(createChainable(doc))
        .mockReturnValueOnce(
          createChainable(incomeDoc({ type: TransactionType.EXPENSE })),
        );

      await expect(
        service.update(HOUSEHOLD_ID, TXN_ID, {
          reimbursement: {
            status: ReimbursementStatus.REIMBURSED,
            reimbursedAt: '2026-09-15',
            reimbursedByTransactionId: INCOME_TXN_ID,
          },
        }),
      ).rejects.toThrow(
        new BadRequestException(
          'reimbursedByTransactionId must reference an income transaction',
        ),
      );
      expect(doc.save).not.toHaveBeenCalled();
    });

    it('remove of an income unsets the link on expenses it reimbursed', async () => {
      const income = incomeDoc();
      mockModel.findById.mockReturnValue(createChainable(income));

      await service.remove(HOUSEHOLD_ID, INCOME_TXN_ID);

      expect(mockModel.updateMany).toHaveBeenCalledTimes(1);
      expect(mockModel.updateMany).toHaveBeenCalledWith(
        {
          householdId: new Types.ObjectId(HOUSEHOLD_ID),
          'reimbursement.reimbursedByTransactionId': income._id,
        },
        { $unset: { 'reimbursement.reimbursedByTransactionId': 1 } },
      );
    });

    it('remove of an expense does not touch other transactions', async () => {
      // Retyping an income already unsets links to it, so only an income
      // can be the target of a link.
      mockModel.findById.mockReturnValue(createChainable(txnDoc()));

      await service.remove(HOUSEHOLD_ID, TXN_ID);

      expect(mockModel.updateMany).not.toHaveBeenCalled();
    });

    it('remove reverses the balance before unsetting links, and rethrows a failed unset', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      mockModel.findById.mockReturnValue(createChainable(incomeDoc()));
      const failing = createChainable();
      failing.exec = jest.fn().mockRejectedValue(new Error('mongo down'));
      mockModel.updateMany.mockReturnValue(failing);

      await expect(service.remove(HOUSEHOLD_ID, INCOME_TXN_ID)).rejects.toThrow(
        'mongo down',
      );

      expect(accountsService.applyBalanceDelta).toHaveBeenCalledWith(
        HOUSEHOLD_ID,
        ACC_A,
        -4200,
      );
      expect(
        accountsService.applyBalanceDelta.mock.invocationCallOrder[0],
      ).toBeLessThan(mockModel.updateMany.mock.invocationCallOrder[0]);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          householdId: HOUSEHOLD_ID,
          transactionId: INCOME_TXN_ID,
        }),
        expect.stringMatching(/mongo down/),
      );
    });

    it('update retyping an income to an expense unsets links to it', async () => {
      const income = incomeDoc();
      mockModel.findById.mockReturnValue(createChainable(income));

      await service.update(HOUSEHOLD_ID, INCOME_TXN_ID, {
        type: TransactionType.EXPENSE,
      });

      expect(mockModel.updateMany).toHaveBeenCalledTimes(1);
      expect(mockModel.updateMany).toHaveBeenCalledWith(
        {
          householdId: new Types.ObjectId(HOUSEHOLD_ID),
          'reimbursement.reimbursedByTransactionId': income._id,
        },
        { $unset: { 'reimbursement.reimbursedByTransactionId': 1 } },
      );
      expect(income.save).toHaveBeenCalledTimes(1);
    });

    it('update of an income that stays income does not unset links', async () => {
      mockModel.findById.mockReturnValue(createChainable(incomeDoc()));

      await service.update(HOUSEHOLD_ID, INCOME_TXN_ID, { amountCents: 5000 });

      expect(mockModel.updateMany).not.toHaveBeenCalled();
    });

    it('update of an expense does not unset links', async () => {
      mockModel.findById.mockReturnValue(createChainable(txnDoc()));

      await service.update(HOUSEHOLD_ID, TXN_ID, { amountCents: 5000 });

      expect(mockModel.updateMany).not.toHaveBeenCalled();
    });
  });
});
