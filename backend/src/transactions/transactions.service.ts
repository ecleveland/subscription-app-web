import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import {
  Reimbursement,
  ReimbursementStatus,
  Transaction,
  TransactionDocument,
  TransactionType,
} from './schemas/transaction.schema';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { ReimbursementDto } from './dto/reimbursement.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { QueryTransactionDto } from './dto/query-transaction.dto';
import { ExportTransactionsQueryDto } from './dto/export-transactions-query.dto';
import { ImportTransactionsDto } from './dto/import-transactions.dto';
import type {
  ImportResult,
  ImportRowError,
} from './interfaces/import-result.interface';
import { parseAmountToCents } from './csv-import.util';
import {
  CSV_EXPORT_HEADER,
  CsvExportNames,
  CsvExportTransaction,
  toCsvRow,
} from './csv-export.util';
import { AccountsService } from '../accounts/accounts.service';
import type { AccountDocument } from '../accounts/schemas/account.schema';
import { CategoriesService } from '../categories/categories.service';
import { LabelsService } from '../labels/labels.service';
import { labelFilterValue } from '../labels/dto/label-filter';
import { utcDay } from '../common/utc-date.util';

// The normalized, validated reference/effect shape of a transaction, derived
// from a create DTO or an existing doc merged with a patch. `categoryId` is set
// only for income/expense; `transferAccountId` only for transfers.
interface ResolvedTransaction {
  type: TransactionType;
  accountId: string;
  amountCents: number;
  categoryId?: string;
  transferAccountId?: string;
}

interface BalanceDelta {
  accountId: string;
  deltaCents: number;
}

export interface PaginatedTransactions {
  data: TransactionDocument[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
  };
}

// One row of the monthly budget-vs-actual aggregation: the summed magnitude of
// a household's transactions in a single category, split by type. `categoryId`
// is a hex string (the aggregation's ObjectId `_id` stringified) so callers can
// key a plain Map without ObjectId reference-equality pitfalls. It is null
// for income/expense transactions saved without a category, so each caller
// decides whether to skip them or roll them up. Transfers are excluded — they
// carry no category and are net-zero to the budget.
export interface MonthlyCategoryActual {
  categoryId: string | null;
  type: TransactionType.INCOME | TransactionType.EXPENSE;
  totalCents: number;
}

/**
 * One occurrence of a recurring schedule, in ledger terms (VEG-467). The
 * scheduler translates its own `RecurringType` into a `TransactionType` before
 * calling, so this module stays independent of the recurring enum — the two are
 * deliberately distinct (recurring has no `transfer` case).
 */
export interface RecurringOccurrence {
  recurringId: string;
  accountId: string;
  categoryId: string;
  memberId?: string;
  type: TransactionType.INCOME | TransactionType.EXPENSE;
  amountCents: number;
  /** The occurrence's date; normalized to UTC midnight before persisting. */
  date: Date;
  payee: string;
  notes?: string;
  tags: string[];
  /** The schedule's business label, copied onto the ledger row. */
  labelId?: string;
}

export interface MaterializeResult {
  materialized: boolean;
  /** The occurrence already existed — a resumed run, not an error. */
  duplicate: boolean;
  transactionId?: string;
}

// A YYYY-MM-DD value with no time part.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class TransactionsService {
  private readonly logger = new Logger(TransactionsService.name);

  constructor(
    @InjectModel(Transaction.name)
    private readonly transactionModel: Model<TransactionDocument>,
    private readonly accountsService: AccountsService,
    private readonly categoriesService: CategoriesService,
    private readonly labelsService: LabelsService,
  ) {}

  async create(
    householdId: string,
    memberId: string,
    dto: CreateTransactionDto,
  ): Promise<TransactionDocument> {
    const resolved = this.normalize({
      type: dto.type,
      accountId: dto.accountId,
      amountCents: dto.amountCents,
      categoryId: dto.categoryId,
      transferAccountId: dto.transferAccountId,
    });
    const labelId = dto.labelId ?? undefined;
    this.assertLabelAllowedOnType(resolved.type, labelId);
    await this.validateReferences(householdId, resolved, true);
    if (labelId) {
      await this.labelsService.assertAssignable(householdId, labelId);
    }
    const reimbursement = dto.reimbursement ?? undefined;
    await this.assertReimbursementValid(
      householdId,
      resolved.type,
      labelId,
      reimbursement,
    );

    const created = await new this.transactionModel({
      householdId: new Types.ObjectId(householdId),
      accountId: new Types.ObjectId(resolved.accountId),
      categoryId: resolved.categoryId
        ? new Types.ObjectId(resolved.categoryId)
        : undefined,
      transferAccountId: resolved.transferAccountId
        ? new Types.ObjectId(resolved.transferAccountId)
        : undefined,
      labelId: labelId ? new Types.ObjectId(labelId) : undefined,
      reimbursement: this.toStoredReimbursement(reimbursement),
      memberId: memberId ? new Types.ObjectId(memberId) : undefined,
      type: resolved.type,
      amountCents: resolved.amountCents,
      date: dto.date,
      payee: dto.payee,
      notes: dto.notes,
      tags: dto.tags ?? [],
      cleared: dto.cleared ?? false,
    }).save();

    await this.syncBalances(
      householdId,
      [],
      this.balanceDeltas(resolved),
      created._id.toString(),
    );
    this.logger.log(
      { householdId, transactionId: created._id.toString() },
      'Transaction created',
    );
    return created;
  }

  /**
   * Write one occurrence of a recurring schedule into the ledger (VEG-467).
   *
   * Separate from `create()` deliberately: that path takes a DTO with no
   * `recurringId` (the global `whitelist: true` would strip it), re-resolves
   * both references per call, and throws `BadRequestException` on archived
   * references — the wrong control flow inside a scheduler batch. Balance sync
   * is NOT reimplemented here: it goes through the same private
   * `balanceDeltas`/`syncBalances` the manual path uses, so the two cannot
   * drift apart.
   *
   * Reference validation is the CALLER's job — the scheduler resolves the
   * account and category once per schedule (it needs them for the archived
   * checks anyway) rather than twice per occurrence.
   *
   * Ordering is insert → balance, and the caller advances `nextDate` only
   * afterwards. A crash mid-way therefore leaves a complete ledger and, at
   * worst, a cached balance short by one occurrence — recoverable by
   * re-deriving from the ledger. The reverse order would silently lose an
   * occurrence outright, with nothing recording that it should have existed.
   */
  async materializeRecurring(
    householdId: string,
    occurrence: RecurringOccurrence,
  ): Promise<MaterializeResult> {
    // Normalize to UTC midnight: the { recurringId, date } unique index keys on
    // the exact instant, so an occurrence carrying a time-of-day would produce
    // a different key for the same calendar day and a retry would insert twice.
    const date = new Date(utcDay(occurrence.date));

    let created: TransactionDocument;
    try {
      created = await new this.transactionModel({
        householdId: new Types.ObjectId(householdId),
        accountId: new Types.ObjectId(occurrence.accountId),
        categoryId: new Types.ObjectId(occurrence.categoryId),
        memberId: occurrence.memberId
          ? new Types.ObjectId(occurrence.memberId)
          : undefined,
        recurringId: new Types.ObjectId(occurrence.recurringId),
        labelId: occurrence.labelId
          ? new Types.ObjectId(occurrence.labelId)
          : undefined,
        type: occurrence.type,
        amountCents: occurrence.amountCents,
        date,
        payee: occurrence.payee,
        notes: occurrence.notes,
        tags: occurrence.tags ?? [],
        cleared: false,
      }).save();
    } catch (error: unknown) {
      if (!this.isRecurringDuplicateKey(error)) {
        throw error;
      }
      // A previous run already wrote this occurrence and died before advancing
      // nextDate. Skipping the balance apply is the point: the earlier run may
      // already have applied it, and re-applying is the double-count this
      // index exists to prevent.
      //
      // ERROR, not warn, and the message states the consequence: nothing
      // records whether that earlier run's $inc actually landed. If it died
      // between the insert and syncBalances, the cached balance is short by
      // this amount permanently — this path cannot tell, and advancing past
      // the occurrence closes the only chance to retry it. A clean run never
      // reaches here, so this is always worth a human's attention.
      this.logger.error(
        {
          householdId,
          recurringId: occurrence.recurringId,
          date: date.toISOString(),
          accountId: occurrence.accountId,
          amountCents: occurrence.amountCents,
        },
        'Recurring occurrence already materialized; skipping balance apply. If ' +
          'the prior run died before syncing balances, the cached balance is ' +
          'short by this amount and must be re-derived from the ledger.',
      );
      return { materialized: false, duplicate: true };
    }

    await this.syncBalances(
      householdId,
      [],
      this.balanceDeltas({
        type: occurrence.type,
        accountId: occurrence.accountId,
        amountCents: occurrence.amountCents,
        categoryId: occurrence.categoryId,
      }),
      created._id.toString(),
    );
    this.logger.log(
      {
        householdId,
        transactionId: created._id.toString(),
        recurringId: occurrence.recurringId,
      },
      'Recurring occurrence materialized',
    );
    return {
      materialized: true,
      duplicate: false,
      transactionId: created._id.toString(),
    };
  }

  // A duplicate-key error specifically from the { recurringId, date } index.
  // Matched on the EXACT key pattern, not merely "mentions recurringId": a
  // future wider index that happens to include the field is a different
  // constraint, and reporting its violation as "already materialized" would
  // silently skip the balance apply for a write that never landed. An error
  // carrying no keyPattern falls through to a rethrow — the fail-loud
  // direction.
  private isRecurringDuplicateKey(error: unknown): boolean {
    if (!(error instanceof Error) || !('code' in error)) {
      return false;
    }
    if ((error as { code?: number }).code !== 11000) {
      return false;
    }
    const keyPattern = (error as { keyPattern?: Record<string, unknown> })
      .keyPattern;
    const keys = keyPattern === undefined ? [] : Object.keys(keyPattern);
    return keys.length === 2 && keys[0] === 'recurringId' && keys[1] === 'date';
  }

  async findAll(
    householdId: string,
    query: QueryTransactionDto,
  ): Promise<PaginatedTransactions> {
    const filter = this.buildListFilter(householdId, query);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = limit === 0 ? 0 : (page - 1) * limit;

    const total = await this.transactionModel.countDocuments(filter).exec();
    const q = this.transactionModel.find(filter).sort({ date: -1 });
    if (limit !== 0) {
      q.skip(skip).limit(limit);
    }
    const data = await q.exec();

    const totalPages = limit === 0 ? 1 : Math.ceil(total / limit);
    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage: limit === 0 ? false : page < totalPages,
      },
    };
  }

  /**
   * Every transaction the list filters match, oldest first, as CSV chunks. The
   * name lookups run before this resolves, so a failure there is an ordinary
   * exception and not a broken download. They include archived entries, so old
   * rows keep their names. A label id matches that label only, not the labels
   * under it.
   */
  async exportCsv(
    householdId: string,
    query: ExportTransactionsQueryDto,
  ): Promise<AsyncGenerator<string>> {
    const names = await this.loadExportNames(householdId);
    return this.csvChunks(householdId, query, names);
  }

  /**
   * Sum a household's income/expense transactions for a month, grouped by
   * category and type, for the budget-vs-actual reader (VEG-439). One
   * aggregation, no N+1 per category. The month is passed as an explicit UTC
   * `[start, end)` range (the budget layer owns "YYYY-MM" → range), so the match
   * is timezone-stable. Transfers are excluded (no category, net-zero to the
   * budget). `_id` ObjectIds are stringified so callers key a plain Map safely.
   * `extraMatch` adds conditions to the match, such as the spending report's
   * label filter. Its values must already be ObjectIds, because aggregation
   * does not cast.
   */
  async aggregateMonthlyActualsByCategory(
    householdId: string,
    start: Date,
    end: Date,
    extraMatch: Record<string, unknown> = {},
  ): Promise<MonthlyCategoryActual[]> {
    const pipeline: PipelineStage[] = [
      {
        $match: {
          householdId: new Types.ObjectId(householdId),
          type: {
            $in: [TransactionType.INCOME, TransactionType.EXPENSE],
          },
          date: { $gte: start, $lt: end },
          ...extraMatch,
        },
      },
      {
        $group: {
          _id: { categoryId: '$categoryId', type: '$type' },
          totalCents: { $sum: '$amountCents' },
        },
      },
    ];

    const rows = (await this.transactionModel
      .aggregate(pipeline)
      .exec()) as unknown as {
      _id: { categoryId: Types.ObjectId | null; type: TransactionType };
      totalCents: number;
    }[];

    // An income/expense row with no categoryId shouldn't occur (the API
    // requires one), but legacy or imported data can have it. Return it with
    // categoryId null so callers choose how to handle it, and warn so the
    // data-integrity issue surfaces.
    const withoutCategory = rows.filter((r) => r._id.categoryId == null);
    if (withoutCategory.length > 0) {
      this.logger.warn(
        { householdId, count: withoutCategory.length },
        'Found income/expense transactions with no categoryId',
      );
    }
    return rows.map((r) => ({
      categoryId: r._id.categoryId == null ? null : r._id.categoryId.toString(),
      type: r._id.type as TransactionType.INCOME | TransactionType.EXPENSE,
      totalCents: r.totalCents,
    }));
  }

  /**
   * Sum each account's signed balance effect from the ledger, for balance
   * reconciliation (VEG-478). Scoped to one household when `householdId` is
   * given, otherwise every household (the weekly sweep) — account ids are
   * globally unique, so grouping by account across households never collides.
   *
   * The signed arithmetic is the exact twin of `balanceDeltas` (income +amount,
   * expense −amount, transfer −amount at the source): whenever that write-path
   * mapping changes, the `$switch` in `signedDeltaStages` must change with it.
   * A transfer touches TWO accounts, and its destination `+amount` leg lives on
   * a different field (`transferAccountId`), which a single
   * group-by-`accountId` cannot capture — so a `$unionWith` folds in the
   * destination legs before the final group. One pipeline, one consistent
   * snapshot. Returns a Map keyed by stringified account id.
   */
  async sumLedgerDeltasByAccount(
    householdId?: string,
  ): Promise<Map<string, number>> {
    const match: Record<string, unknown> = {};
    if (householdId) {
      match.householdId = new Types.ObjectId(householdId);
    }
    const pipeline: PipelineStage[] = [
      ...this.signedDeltaStages(match, false),
      { $group: { _id: '$account', deltaCents: { $sum: '$delta' } } },
    ];

    const rows = (await this.transactionModel
      .aggregate(pipeline)
      .exec()) as unknown as {
      _id: Types.ObjectId | null;
      deltaCents: number;
    }[];

    const deltas = new Map<string, number>();
    for (const row of rows) {
      // A null group `_id` would mean a transaction with no accountId (or a
      // transfer with no transferAccountId). Schema requires accountId and the
      // union guards `transferAccountId: { $ne: null }`, so this shouldn't
      // occur — but warn rather than crash the sweep on `null.toString()`, and
      // never key the Map on null.
      if (row._id == null) {
        this.logger.warn(
          { householdId: householdId ?? 'all' },
          'Dropped a ledger delta group with a null account id',
        );
        continue;
      }
      deltas.set(row._id.toString(), row.deltaCents);
    }
    return deltas;
  }

  /**
   * Each account's signed ledger delta per UTC month, for transactions dated
   * before `before`. Uses the same signed stages as `sumLedgerDeltasByAccount`,
   * so the net worth report and reconciliation agree on every sign. Both match
   * stages carry the date cutoff, so a transfer's two legs always land in the
   * same month. Returns account id, then "YYYY-MM", then delta cents.
   * `extraMatch` adds conditions to both match stages, such as the net worth
   * report's label filter, with values already cast to ObjectIds. Transfers
   * never carry a label, so a label id filter drops them and 'none' keeps
   * them. Opening balances are not ledger rows, so the caller counts them
   * household-wide whatever the filter.
   */
  async sumLedgerDeltasByAccountAndMonth(
    householdId: string,
    before: Date,
    extraMatch: Record<string, unknown> = {},
  ): Promise<Map<string, Map<string, number>>> {
    const match: Record<string, unknown> = {
      householdId: new Types.ObjectId(householdId),
      date: { $lt: before },
      ...extraMatch,
    };
    const pipeline: PipelineStage[] = [
      ...this.signedDeltaStages(match, true),
      {
        $group: {
          _id: {
            account: '$account',
            month: {
              $dateToString: {
                format: '%Y-%m',
                date: '$date',
                timezone: 'UTC',
              },
            },
          },
          deltaCents: { $sum: '$delta' },
        },
      },
    ];

    const rows = (await this.transactionModel
      .aggregate(pipeline)
      .exec()) as unknown as {
      _id: { account: Types.ObjectId | null; month: string };
      deltaCents: number;
    }[];

    const deltas = new Map<string, Map<string, number>>();
    for (const row of rows) {
      // Same guard as sumLedgerDeltasByAccount. Never key the Map on null.
      if (row._id.account == null) {
        this.logger.warn(
          { householdId, month: row._id.month },
          'Dropped a monthly ledger delta group with a null account id',
        );
        continue;
      }
      const accountId = row._id.account.toString();
      let byMonth = deltas.get(accountId);
      if (!byMonth) {
        byMonth = new Map();
        deltas.set(accountId, byMonth);
      }
      byMonth.set(row._id.month, row.deltaCents);
    }
    return deltas;
  }

  /**
   * The signed ledger arithmetic shared by the reconciliation and net worth
   * sums. Emits one `{ account, delta }` row per balance effect. Income is
   * +amount and expense is -amount at `accountId`. A transfer is -amount at
   * `accountId`, and a `$unionWith` adds its +amount leg at
   * `transferAccountId`. `match` filters both legs. `withDate` carries each
   * transaction's `date` into the rows so a caller can group by month.
   */
  private signedDeltaStages(
    match: Record<string, unknown>,
    withDate: boolean,
  ): PipelineStage[] {
    const date = withDate ? { date: '$date' } : {};
    return [
      { $match: match },
      {
        $project: {
          account: '$accountId',
          delta: {
            $switch: {
              branches: [
                {
                  case: { $eq: ['$type', TransactionType.INCOME] },
                  then: '$amountCents',
                },
                {
                  case: { $eq: ['$type', TransactionType.EXPENSE] },
                  then: { $multiply: ['$amountCents', -1] },
                },
                {
                  case: { $eq: ['$type', TransactionType.TRANSFER] },
                  then: { $multiply: ['$amountCents', -1] },
                },
              ],
              default: 0,
            },
          },
          ...date,
        },
      },
      {
        $unionWith: {
          coll: this.transactionModel.collection.name,
          pipeline: [
            {
              $match: {
                ...match,
                type: TransactionType.TRANSFER,
                transferAccountId: { $ne: null },
              },
            },
            {
              $project: {
                account: '$transferAccountId',
                delta: '$amountCents',
                ...date,
              },
            },
          ],
        },
      },
    ];
  }

  async findOne(householdId: string, id: string): Promise<TransactionDocument> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException(`Transaction with ID "${id}" not found`);
    }
    const transaction = await this.transactionModel.findById(id).exec();
    if (
      !transaction ||
      !new Types.ObjectId(householdId).equals(
        transaction.householdId as unknown as Types.ObjectId,
      )
    ) {
      throw new NotFoundException(`Transaction with ID "${id}" not found`);
    }
    return transaction;
  }

  async update(
    householdId: string,
    id: string,
    dto: UpdateTransactionDto,
  ): Promise<TransactionDocument> {
    const existing = await this.findOne(householdId, id);
    const before = this.fromDocument(existing);

    // Merge the patch onto the current state, then normalize so a type switch
    // drops the now-irrelevant reference (category on a transfer, transfer
    // account on income/expense).
    const merged = this.normalize({
      type: dto.type ?? before.type,
      accountId: dto.accountId ?? before.accountId,
      amountCents: dto.amountCents ?? before.amountCents,
      categoryId: dto.categoryId ?? before.categoryId,
      transferAccountId: dto.transferAccountId ?? before.transferAccountId,
    });
    // A category change is "new activity" for the archived-category rule:
    // corrections to a transaction already on an archived category stay
    // allowed, but re-pointing onto one is blocked like a create.
    await this.validateReferences(
      householdId,
      merged,
      false,
      merged.categoryId !== undefined &&
        merged.categoryId !== before.categoryId,
    );

    // A label sent explicitly with a transfer is a client error. A switch to
    // transfer that leaves labelId out drops the stored label, the way
    // normalize() drops the category. Otherwise undefined leaves the label
    // alone and null clears it. Only a changed label is validated, so an edit
    // to a transaction whose label was archived later stays allowed.
    const currentLabelId = existing.labelId as unknown as
      | Types.ObjectId
      | undefined;
    this.assertLabelAllowedOnType(merged.type, dto.labelId ?? undefined);
    await this.labelsService.assertAssignableIfChanged(
      householdId,
      dto.labelId,
      currentLabelId,
    );
    const nextLabelId =
      merged.type === TransactionType.TRANSFER
        ? undefined
        : dto.labelId === undefined
          ? currentLabelId
          : dto.labelId
            ? new Types.ObjectId(dto.labelId)
            : undefined;

    // A patch that leaves reimbursement out keeps the stored block as it is.
    // Its rules were checked when it was sent, so only the changes this patch
    // makes to the type or label are checked here. Rather than drop the block
    // silently, the client must clear it in the same request, because it
    // records money owed or already paid back. The type comes first. A
    // switch to transfer also drops the label, but the type is the change
    // the client asked for.
    const blockSent = dto.reimbursement !== undefined;
    if (!blockSent && existing.reimbursement) {
      if (merged.type !== TransactionType.EXPENSE) {
        throw new BadRequestException(
          'Clear the reimbursement before changing the type',
        );
      }
      if (!nextLabelId) {
        throw new BadRequestException(
          'Clear the reimbursement before removing the label',
        );
      }
    }
    const sentBlock = dto.reimbursement ?? undefined;
    if (blockSent) {
      await this.assertReimbursementValid(
        householdId,
        merged.type,
        nextLabelId?.toString(),
        sentBlock,
        existing._id.toString(),
      );
    }

    existing.type = merged.type;
    existing.accountId = new Types.ObjectId(
      merged.accountId,
    ) as unknown as typeof existing.accountId;
    existing.amountCents = merged.amountCents;
    existing.categoryId = (merged.categoryId
      ? new Types.ObjectId(merged.categoryId)
      : undefined) as unknown as typeof existing.categoryId;
    existing.transferAccountId = (merged.transferAccountId
      ? new Types.ObjectId(merged.transferAccountId)
      : undefined) as unknown as typeof existing.transferAccountId;
    existing.labelId = nextLabelId as unknown as typeof existing.labelId;
    if (blockSent) {
      existing.reimbursement = this.toStoredReimbursement(sentBlock);
    }
    if (dto.date !== undefined) existing.date = new Date(dto.date);
    if (dto.payee !== undefined) existing.payee = dto.payee;
    if (dto.notes !== undefined) existing.notes = dto.notes;
    if (dto.tags !== undefined) existing.tags = dto.tags;
    if (dto.cleared !== undefined) existing.cleared = dto.cleared;
    const saved = await existing.save();

    // Reverse the old effect on the old account(s), then apply the new effect.
    await this.syncBalances(
      householdId,
      this.balanceDeltas(before),
      this.balanceDeltas(merged),
      id,
    );

    // Only an income can pay an expense back, so a row that stops being one
    // drops the links to it. The linked expenses stay reimbursed.
    if (
      before.type === TransactionType.INCOME &&
      merged.type !== TransactionType.INCOME
    ) {
      await this.unsetLinksTo(householdId, existing);
    }

    this.logger.log({ householdId, transactionId: id }, 'Transaction updated');
    return saved;
  }

  async remove(householdId: string, id: string): Promise<void> {
    const existing = await this.findOne(householdId, id);
    const before = this.fromDocument(existing);

    await this.transactionModel
      .deleteOne({ _id: existing._id } as Record<string, unknown>)
      .exec();

    // Reverse the deleted transaction's effect on its account balance(s).
    await this.syncBalances(householdId, this.balanceDeltas(before), [], id);

    // Only an income can be linked, because update() unsets the links to an
    // income that is retyped. The linked expenses stay reimbursed.
    if (existing.type === TransactionType.INCOME) {
      await this.unsetLinksTo(householdId, existing);
    }
    this.logger.log({ householdId, transactionId: id }, 'Transaction deleted');
  }

  /**
   * Bulk-import already-parsed CSV rows into one account. Each row's amount is
   * parsed to signed cents (sign → expense/income); category column maps by name
   * to a seeded category, falling back to the household's default. Rows with an
   * unparseable amount/date are reported as row-level errors without aborting
   * the batch; rows duplicating an existing (or already-in-batch) transaction
   * are skipped so re-importing the same file is idempotent. The account balance
   * is adjusted once with the net delta of everything imported.
   */
  async importTransactions(
    householdId: string,
    memberId: string,
    dto: ImportTransactionsDto,
  ): Promise<ImportResult> {
    const account = await this.assertAccountInHousehold(
      householdId,
      dto.accountId,
    );
    if (account.isArchived) {
      throw new BadRequestException('Cannot import into an archived account');
    }

    const { byName, fallbackId } =
      await this.categoriesService.resolveImportCategories(householdId);
    if (!fallbackId) {
      throw new BadRequestException(
        'The household has no categories to import against',
      );
    }

    const accountId = account._id;
    const errors: ImportRowError[] = [];

    // Phase 1: parse each row to a candidate (or a row-level error).
    const candidates: {
      doc: Record<string, unknown>;
      type: TransactionType;
      amountCents: number;
      key: string;
    }[] = [];
    for (let i = 0; i < dto.rows.length; i++) {
      const row = dto.rows[i];
      const cents = parseAmountToCents(row[dto.mapping.amount]);
      if (cents === null) {
        errors.push({ row: i, message: 'Unparseable amount' });
        continue;
      }
      if (cents === 0) {
        errors.push({ row: i, message: 'Zero amount' });
        continue;
      }
      const date = new Date(row[dto.mapping.date]);
      if (Number.isNaN(date.getTime())) {
        errors.push({ row: i, message: 'Unparseable date' });
        continue;
      }

      const type = cents < 0 ? TransactionType.EXPENSE : TransactionType.INCOME;
      const amountCents = Math.abs(cents);
      const payee = dto.mapping.payee
        ? row[dto.mapping.payee]?.trim() || undefined
        : undefined;
      let categoryId = fallbackId;
      if (dto.mapping.category) {
        const name = row[dto.mapping.category]?.trim().toLowerCase();
        if (name && byName.has(name)) {
          categoryId = byName.get(name) as Types.ObjectId;
        }
      }

      candidates.push({
        doc: {
          householdId: new Types.ObjectId(householdId),
          accountId,
          categoryId,
          memberId: memberId ? new Types.ObjectId(memberId) : undefined,
          type,
          amountCents,
          date,
          payee,
          tags: [],
          cleared: false,
        },
        type,
        amountCents,
        // Dedupe on account + date + amount + type + payee. A null/empty payee
        // is normalized so re-imports of payee-less rows still match.
        key: `${date.getTime()}|${amountCents}|${type}|${payee ?? ''}`,
      });
    }

    // Phase 2: dedupe against existing transactions (one scoped query for the
    // batch's date window, instead of a query per row) and within the batch.
    const seen = await this.existingImportKeys(
      householdId,
      accountId,
      candidates,
    );
    const docs: Record<string, unknown>[] = [];
    let skipped = 0;
    for (const candidate of candidates) {
      if (seen.has(candidate.key)) {
        skipped += 1;
        continue;
      }
      seen.add(candidate.key);
      docs.push(candidate.doc);
    }

    // Phase 3: insert (unordered so one bad row can't strand the rest) and apply
    // the balance delta derived from what ACTUALLY persisted — never from the
    // intended set, so a partial insert can't over-apply the balance.
    let inserted: { type: TransactionType; amountCents: number }[] = [];
    if (docs.length > 0) {
      try {
        inserted = (await this.transactionModel.insertMany(docs, {
          ordered: false,
        })) as unknown as { type: TransactionType; amountCents: number }[];
      } catch (error: unknown) {
        // ordered:false → valid docs still insert; Mongoose attaches the ones
        // that landed. Apply the balance for exactly those and surface a
        // row-less error for the shortfall so it isn't silently lost.
        const partial = (error as { insertedDocs?: typeof inserted })
          .insertedDocs;
        inserted = Array.isArray(partial) ? partial : [];
        const failed = docs.length - inserted.length;
        this.logger.error(
          { householdId, accountId: dto.accountId, failed },
          `CSV import: ${failed} row(s) failed to persist`,
        );
        for (let n = 0; n < failed; n++) {
          errors.push({ row: -1, message: 'Failed to persist row' });
        }
      }
    }

    const appliedDelta = inserted.reduce(
      (sum, d) =>
        sum +
        (d.type === TransactionType.EXPENSE ? -d.amountCents : d.amountCents),
      0,
    );
    try {
      await this.accountsService.applyBalanceDelta(
        householdId,
        accountId.toString(),
        appliedDelta,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { householdId, accountId: dto.accountId, imported: inserted.length },
        `Import balance apply failed after rows were persisted; cached balance ` +
          `may be drifted: ${message}`,
      );
      throw error;
    }

    this.logger.log(
      {
        householdId,
        accountId: dto.accountId,
        imported: inserted.length,
        skipped,
      },
      'Transactions imported',
    );
    return { imported: inserted.length, skipped, errors };
  }

  // Build the set of dedupe keys for transactions already stored on the account
  // within the batch's date window — one query, vs a findOne per row.
  private async existingImportKeys(
    householdId: string,
    accountId: Types.ObjectId,
    candidates: { doc: Record<string, unknown> }[],
  ): Promise<Set<string>> {
    const keys = new Set<string>();
    if (candidates.length === 0) {
      return keys;
    }
    const dates = candidates.map((c) => c.doc.date as Date);
    const min = new Date(Math.min(...dates.map((d) => d.getTime())));
    const max = new Date(Math.max(...dates.map((d) => d.getTime())));

    const existing = await this.transactionModel
      .find({
        householdId: new Types.ObjectId(householdId),
        accountId,
        date: { $gte: min, $lte: max },
      } as Record<string, unknown>)
      .select('date amountCents type payee')
      .lean()
      .exec();

    for (const t of existing as unknown as {
      date: Date;
      amountCents: number;
      type: TransactionType;
      payee?: string;
    }[]) {
      keys.add(
        `${new Date(t.date).getTime()}|${t.amountCents}|${t.type}|${t.payee ?? ''}`,
      );
    }
    return keys;
  }

  // --- helpers -------------------------------------------------------------

  // The Mongo filter for the list query params, shared by findAll and
  // exportCsv so the export always holds the rows the list shows.
  private buildListFilter(
    householdId: string,
    query: ExportTransactionsQueryDto,
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = {
      householdId: new Types.ObjectId(householdId),
    };
    if (query.accountId) {
      filter.accountId = new Types.ObjectId(query.accountId);
    }
    if (query.categoryId) {
      filter.categoryId = new Types.ObjectId(query.categoryId);
    }
    if (query.recurringId) {
      filter.recurringId = new Types.ObjectId(query.recurringId);
    }
    if (query.labelId) {
      filter.labelId = labelFilterValue(query.labelId);
    }
    if (query.type) {
      filter.type = query.type;
    }
    if (query.cleared !== undefined) {
      filter.cleared = query.cleared;
    }
    if (query.dateFrom || query.dateTo) {
      const range: Record<string, Date> = {};
      if (query.dateFrom) range.$gte = new Date(query.dateFrom);
      if (query.dateTo) {
        // A date-only dateTo means the whole UTC day, so a transaction stored
        // later that day, as a datetime or a CSV import, still matches. A
        // dateTo with a time is an inclusive bound at that instant.
        if (DATE_ONLY.test(query.dateTo)) {
          const nextDay = new Date(`${query.dateTo}T00:00:00.000Z`);
          nextDay.setUTCDate(nextDay.getUTCDate() + 1);
          range.$lt = nextDay;
        } else {
          range.$lte = new Date(query.dateTo);
        }
      }
      filter.date = range;
    }
    return filter;
  }

  // The header, then one chunk per row. Rows come from a cursor so a large
  // ledger is never held in memory.
  private async *csvChunks(
    householdId: string,
    query: ExportTransactionsQueryDto,
    names: CsvExportNames,
  ): AsyncGenerator<string> {
    yield `${CSV_EXPORT_HEADER}\r\n`;

    const cursor = this.transactionModel
      .find(this.buildListFilter(householdId, query))
      .sort({ date: 1, _id: 1 })
      .lean()
      .cursor();
    try {
      for await (const tx of cursor) {
        yield `${toCsvRow(tx as unknown as CsvExportTransaction, names)}\r\n`;
      }
    } finally {
      // A Mongoose cursor has no return method, so leaving the loop early does
      // not close it. A failed close is only logged, because throwing here
      // would hide a read error or break a download that has every row.
      try {
        await cursor.close();
      } catch (error: unknown) {
        this.logger.warn(
          { householdId, err: error },
          'Closing the CSV export cursor failed',
        );
      }
    }
  }

  private async loadExportNames(householdId: string): Promise<CsvExportNames> {
    const [categories, labels, accounts] = await Promise.all([
      this.categoriesService.listCategories(householdId, true),
      this.labelsService.list(householdId, true),
      this.accountsService.findAll(householdId, true),
    ]);
    const byId = (docs: { _id: Types.ObjectId; name: string }[]) =>
      new Map(docs.map((doc) => [doc._id.toString(), doc.name]));
    return {
      categories: byId(categories),
      labels: byId(labels),
      accounts: byId(accounts),
    };
  }

  // Normalize a desired transaction state: clear the reference that doesn't
  // apply to the type so a type switch can't carry a stale category/transfer.
  private normalize(input: ResolvedTransaction): ResolvedTransaction {
    if (input.type === TransactionType.TRANSFER) {
      return { ...input, categoryId: undefined };
    }
    return { ...input, transferAccountId: undefined };
  }

  // Validate that every referenced account/category belongs to the caller's
  // household and that the type/reference combination is coherent. Bad
  // references are a client error (400), not a 404 — the transaction itself is
  // what's being created/updated.
  private async validateReferences(
    householdId: string,
    t: ResolvedTransaction,
    forCreate = false,
    // Whether t.categoryId represents NEW activity for the archived-category
    // rule: always on create; on update only when the category is changing.
    categoryIsNew = forCreate,
  ): Promise<void> {
    const account = await this.assertAccountInHousehold(
      householdId,
      t.accountId,
    );
    // New activity can't be recorded against an archived account, but updates
    // and deletes still must work so existing entries can be corrected/reversed.
    if (forCreate && account.isArchived) {
      throw new BadRequestException(
        'Cannot record a transaction on an archived account',
      );
    }

    if (t.type === TransactionType.TRANSFER) {
      if (!t.transferAccountId) {
        throw new BadRequestException(
          'A transfer requires a transferAccountId',
        );
      }
      if (t.transferAccountId === t.accountId) {
        throw new BadRequestException(
          'A transfer must use two different accounts',
        );
      }
      const destination = await this.assertAccountInHousehold(
        householdId,
        t.transferAccountId,
      );
      if (forCreate && destination.isArchived) {
        throw new BadRequestException('Cannot transfer to an archived account');
      }
    } else {
      if (!t.categoryId) {
        throw new BadRequestException(
          'Income and expense transactions require a categoryId',
        );
      }
      const category = await this.categoriesService.findInHousehold(
        householdId,
        t.categoryId,
      );
      if (!category) {
        throw new BadRequestException(
          'categoryId does not reference a category in this household',
        );
      }
      // Mirror the archived-account rule: no new activity against an archived
      // category. Corrections to a transaction that already sits on an
      // archived category stay allowed; creating or re-pointing does not.
      if (categoryIsNew && category.isArchived) {
        throw new BadRequestException(
          'Cannot record a transaction against an archived category',
        );
      }
    }
  }

  // A transfer is net-zero to the household; a label on it would double-count
  // on the business view.
  private assertLabelAllowedOnType(
    type: TransactionType,
    labelId: string | undefined,
  ): void {
    if (labelId && type === TransactionType.TRANSFER) {
      throw new BadRequestException('A transfer cannot carry a label');
    }
  }

  // The reimbursement rules (VEG-700), checked against the transaction as it
  // will be saved. Standalone so the VEG-699 bulk route can reuse it. Label
  // and type come first, then the shape for the status, then the link
  // lookup, so a client sees the cheapest fix first. selfId is the row being
  // updated, absent on create. The link's amount is not compared, because
  // one income can pay back several expenses or only part of one.
  private async assertReimbursementValid(
    householdId: string,
    type: TransactionType,
    labelId: string | undefined,
    block: ReimbursementDto | undefined,
    selfId?: string,
  ): Promise<void> {
    if (!block) {
      return;
    }
    if (!labelId) {
      throw new BadRequestException(
        'Only a labeled expense can be marked reimbursable. Add a label first',
      );
    }
    if (type !== TransactionType.EXPENSE) {
      throw new BadRequestException(
        'Only an expense can be marked reimbursable',
      );
    }
    if (block.status === ReimbursementStatus.REIMBURSED) {
      if (!block.reimbursedAt) {
        throw new BadRequestException(
          'reimbursedAt is required when status is reimbursed',
        );
      }
    } else if (block.reimbursedAt || block.reimbursedByTransactionId) {
      throw new BadRequestException(
        'reimbursedAt and reimbursedByTransactionId must be absent when status is owed',
      );
    }
    if (!block.reimbursedByTransactionId) {
      return;
    }
    // The lookup below would find the stored row, which may still be income
    // while this request turns it into an expense.
    if (
      selfId !== undefined &&
      block.reimbursedByTransactionId.toLowerCase() === selfId.toLowerCase()
    ) {
      throw new BadRequestException(
        'reimbursedByTransactionId cannot reference the transaction itself',
      );
    }

    let linked: TransactionDocument;
    try {
      linked = await this.findOne(householdId, block.reimbursedByTransactionId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new BadRequestException(
          'reimbursedByTransactionId does not reference a transaction in this household',
        );
      }
      throw error;
    }
    if (linked.type !== TransactionType.INCOME) {
      throw new BadRequestException(
        'reimbursedByTransactionId must reference an income transaction',
      );
    }
  }

  // The stored form of a validated block. Undefined clears the field.
  private toStoredReimbursement(
    block: ReimbursementDto | undefined,
  ): Reimbursement | undefined {
    if (!block) {
      return undefined;
    }
    return {
      status: block.status,
      reimbursedAt: block.reimbursedAt
        ? new Date(block.reimbursedAt)
        : undefined,
      reimbursedByTransactionId: (block.reimbursedByTransactionId
        ? new Types.ObjectId(block.reimbursedByTransactionId)
        : undefined) as unknown as Reimbursement['reimbursedByTransactionId'],
    };
  }

  // Unset the link on every expense that the given income paid back. Runs
  // after the row and its balances are written, so a failure here leaves a
  // dangling link but no balance drift. Logged like syncBalances so the
  // failure is greppable, then rethrown.
  private async unsetLinksTo(
    householdId: string,
    income: TransactionDocument,
  ): Promise<void> {
    try {
      await this.transactionModel
        .updateMany(
          {
            householdId: new Types.ObjectId(householdId),
            'reimbursement.reimbursedByTransactionId': income._id,
          } as Record<string, unknown>,
          { $unset: { 'reimbursement.reimbursedByTransactionId': 1 } },
        )
        .exec();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { householdId, transactionId: income._id.toString() },
        `Unsetting reimbursement links failed after the transaction was ` +
          `written; expenses may still link to it: ${message}`,
      );
      throw error;
    }
  }

  private async assertAccountInHousehold(
    householdId: string,
    accountId: string,
  ): Promise<AccountDocument> {
    try {
      return await this.accountsService.findOne(householdId, accountId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new BadRequestException(
          `accountId "${accountId}" does not reference an account in this household`,
        );
      }
      throw error;
    }
  }

  // The signed integer effect(s) a transaction has on account balances.
  private balanceDeltas(t: ResolvedTransaction): BalanceDelta[] {
    switch (t.type) {
      case TransactionType.INCOME:
        return [{ accountId: t.accountId, deltaCents: t.amountCents }];
      case TransactionType.EXPENSE:
        return [{ accountId: t.accountId, deltaCents: -t.amountCents }];
      case TransactionType.TRANSFER:
        return [
          { accountId: t.accountId, deltaCents: -t.amountCents },
          {
            accountId: t.transferAccountId as string,
            deltaCents: t.amountCents,
          },
        ];
    }
  }

  /**
   * Reverse a set of old balance effects and apply a set of new ones, keeping
   * cached account balances in sync after a transaction write.
   *
   * Accepted trade-off: this app has no multi-document transactions (consistent
   * with the rest of the codebase), so the transaction document is persisted
   * before these `$inc`s run. If one throws — including the second leg of a
   * transfer after the first succeeded — the cached balance can drift from the
   * ledger. We can't roll back here, so we log the failure with full context
   * (turning a silent drift into a greppable event) and rethrow; the balance can
   * be re-derived from the ledger if reconciliation is ever needed.
   */
  private async syncBalances(
    householdId: string,
    reverse: BalanceDelta[],
    apply: BalanceDelta[],
    transactionId: string,
  ): Promise<void> {
    try {
      await this.applyDeltas(householdId, reverse, -1);
      await this.applyDeltas(householdId, apply, 1);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { householdId, transactionId },
        `Balance sync failed after the transaction was persisted; cached ` +
          `balance may be drifted from the ledger: ${message}`,
      );
      throw error;
    }
  }

  private async applyDeltas(
    householdId: string,
    deltas: BalanceDelta[],
    sign: 1 | -1,
  ): Promise<void> {
    for (const { accountId, deltaCents } of deltas) {
      await this.accountsService.applyBalanceDelta(
        householdId,
        accountId,
        sign * deltaCents,
      );
    }
  }

  private fromDocument(doc: TransactionDocument): ResolvedTransaction {
    return {
      type: doc.type,
      accountId: (doc.accountId as unknown as Types.ObjectId).toString(),
      amountCents: doc.amountCents,
      categoryId: doc.categoryId
        ? (doc.categoryId as unknown as Types.ObjectId).toString()
        : undefined,
      transferAccountId: doc.transferAccountId
        ? (doc.transferAccountId as unknown as Types.ObjectId).toString()
        : undefined,
    };
  }
}
