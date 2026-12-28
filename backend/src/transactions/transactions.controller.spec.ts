import { Logger, StreamableFile } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PassThrough } from 'stream';
import { TransactionsController } from './transactions.controller';
import { TransactionsService } from './transactions.service';
import { TransactionType } from './schemas/transaction.schema';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { HouseholdGuard } from '../households/guards/household.guard';

describe('TransactionsController', () => {
  let controller: TransactionsController;
  let service: jest.Mocked<
    Pick<
      TransactionsService,
      'create' | 'findAll' | 'exportCsv' | 'findOne' | 'update' | 'remove'
    >
  >;

  const mockReq = {
    user: { userId: 'user-1', username: 'testuser', role: 'user' },
    household: { householdId: 'hh-1', memberId: 'member-1', role: 'owner' },
  } as any;

  // A real stream, so close and destroy behave as they do on a response.
  function mockRes(overrides: Record<string, unknown> = {}) {
    const res: any = Object.assign(new PassThrough(), {
      headersSent: false,
      removeHeader: jest.fn(),
      json: jest.fn(),
      ...overrides,
    });
    res.status = jest.fn().mockReturnValue(res);
    return res;
  }

  beforeEach(async () => {
    service = {
      create: jest.fn().mockResolvedValue({ _id: 'txn-1' }),
      findAll: jest.fn().mockResolvedValue({ data: [], meta: {} }),
      exportCsv: jest.fn().mockImplementation(() =>
        Promise.resolve(
          (async function* () {
            yield await Promise.resolve('header\r\n');
            yield 'row\r\n';
          })(),
        ),
      ),
      findOne: jest.fn().mockResolvedValue({ _id: 'txn-1' }),
      update: jest.fn().mockResolvedValue({ _id: 'txn-1' }),
      remove: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [{ provide: TransactionsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(HouseholdGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<TransactionsController>(TransactionsController);
  });

  it('create passes householdId and memberId from the request', async () => {
    const dto = {
      accountId: 'a',
      type: TransactionType.EXPENSE,
      amountCents: 100,
      date: '2026-06-17',
      categoryId: 'c',
    };
    await controller.create(mockReq, dto);
    expect(service.create).toHaveBeenCalledWith('hh-1', 'member-1', dto);
  });

  it('findAll delegates with the household id and query', async () => {
    const query = { accountId: 'a' };
    await controller.findAll(mockReq, query);
    expect(service.findAll).toHaveBeenCalledWith('hh-1', query);
  });

  it('exportCsv streams the household export as a CSV attachment', async () => {
    const query = { labelId: 'any', dateFrom: '2026-01-01' };
    const file = await controller.exportCsv(mockReq, query, mockRes());

    expect(service.exportCsv).toHaveBeenCalledWith('hh-1', query);
    expect(file).toBeInstanceOf(StreamableFile);
    expect(file.getHeaders()).toMatchObject({
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="transactions.csv"',
    });

    let body = '';
    for await (const chunk of file.getStream()) {
      body += String(chunk);
    }
    expect(body).toBe('header\r\nrow\r\n');
  });

  describe('exportCsv failures', () => {
    let logError: jest.SpyInstance;

    beforeEach(() => {
      logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => logError.mockRestore());

    it('destroys the response and logs when headers were already sent', async () => {
      const res = mockRes({ headersSent: true });
      const file = await controller.exportCsv(mockReq, {}, res);
      const error = new Error('cursor lost');

      file.errorHandler(error, res);

      expect(res.destroyed).toBe(true);
      expect(res.status).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        { householdId: 'hh-1', err: error },
        expect.any(String),
      );
    });

    it('answers a generic JSON 500 and logs when headers were not sent', async () => {
      const res = mockRes();
      const file = await controller.exportCsv(mockReq, {}, res);
      const error = new Error('db secret');

      file.errorHandler(error, res);

      expect(res.destroyed).toBe(false);
      // Nest sets both CSV headers before it starts the stream.
      expect(res.removeHeader).toHaveBeenCalledWith('Content-Type');
      expect(res.removeHeader).toHaveBeenCalledWith('Content-Disposition');
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        statusCode: 500,
        message: 'Internal server error',
      });
      expect(logError).toHaveBeenCalledWith(
        { householdId: 'hh-1', err: error },
        expect.any(String),
      );
    });

    it('destroys the source when the response closes early', async () => {
      const res = mockRes();
      const file = await controller.exportCsv(mockReq, {}, res);
      expect(file.getStream().destroyed).toBe(false);

      res.destroy();
      await new Promise((resolve) => setImmediate(resolve));

      expect(file.getStream().destroyed).toBe(true);
    });

    it('destroys the source when the client left during the name lookups', async () => {
      const res = mockRes();
      res.destroy();
      await new Promise((resolve) => setImmediate(resolve));

      const file = await controller.exportCsv(mockReq, {}, res);
      await new Promise((resolve) => setImmediate(resolve));

      expect(file.getStream().destroyed).toBe(true);
    });
  });

  it('findOne delegates scoped to the household', async () => {
    await controller.findOne(mockReq, 'txn-1');
    expect(service.findOne).toHaveBeenCalledWith('hh-1', 'txn-1');
  });

  it('update delegates the patch', async () => {
    const dto = { amountCents: 200 };
    await controller.update(mockReq, 'txn-1', dto);
    expect(service.update).toHaveBeenCalledWith('hh-1', 'txn-1', dto);
  });

  it('remove delegates scoped to the household', async () => {
    await controller.remove(mockReq, 'txn-1');
    expect(service.remove).toHaveBeenCalledWith('hh-1', 'txn-1');
  });
});
