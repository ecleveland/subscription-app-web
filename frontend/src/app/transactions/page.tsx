'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAccounts } from '@/lib/accounts-context';
import {
  listTransactions,
  deleteTransaction,
} from '@/lib/transactions';
import {
  downloadTransactionsCsv,
  type TransactionExportFilters,
} from '@/lib/csv';
import { listCategories } from '@/lib/categories';
import {
  listLabels,
  LABEL_FILTER_ANY,
  LABEL_FILTER_NONE,
  withLabel,
} from '@/lib/labels';
import { formatMonth } from '@/lib/budget';
import { isValidMonth } from '@/lib/reports';
import { formatCents, formatDate } from '@/lib/utils';
import { showErrorToast, showSuccessToast } from '@/lib/toast';
import TransactionForm from '@/components/TransactionForm';
import CsvImportWizard from '@/components/CsvImportWizard';
import ConfirmDialog from '@/components/ConfirmDialog';
import LabelChip from '@/components/LabelChip';
import ReimbursementMarker from '@/components/ReimbursementMarker';
import type {
  BudgetCategory,
  Label,
  PaginationMeta,
  Transaction,
  TransactionType,
} from '@/lib/types';

const PAGE_SIZE = 20;

// useSearchParams (for the recurring-schedule deep link) requires a Suspense
// boundary under the App Router; wrap the page so the build doesn't opt the
// whole route into client-side rendering.
export default function TransactionsPage() {
  return (
    <Suspense fallback={<p className="text-muted px-4 py-8">Loading…</p>}>
      <TransactionsPageInner />
    </Suspense>
  );
}

function TransactionsPageInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const {
    accounts,
    error: accountsError,
    refresh: refreshAccounts,
  } = useAccounts();
  const [categories, setCategories] = useState<BudgetCategory[]>([]);
  const [labels, setLabels] = useState<Label[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [meta, setMeta] = useState<PaginationMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [editing, setEditing] = useState<Transaction | null>(null);
  const [deleting, setDeleting] = useState<Transaction | null>(null);

  // Filters.
  const [accountId, setAccountId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [type, setType] = useState<'' | TransactionType>('');
  // Empty is all labels. LABEL_FILTER_NONE is Personal, LABEL_FILTER_ANY is
  // every label. The Business page's month links seed it through ?labelId=,
  // and the select changes it without touching the URL.
  const urlLabelId = searchParams.get('labelId') ?? '';
  const [labelId, setLabelId] = useState(urlLabelId);
  // Derived from ?recurringId= (a schedule's "History" deep link, VEG-470) so
  // the URL is the single source of truth — a second History click that only
  // changes the query param re-applies the filter without a remount.
  const recurringId = searchParams.get('recurringId') ?? '';
  // A month from the Business page chart, read from the URL like recurringId.
  const dateFrom = searchParams.get('dateFrom') ?? '';
  const dateTo = searchParams.get('dateTo') ?? '';
  const urlMonth = (dateFrom || dateTo).slice(0, 7);
  // Clear, back and forward change the URL without a remount. When the
  // label or month in the URL changes, take its label and start from page 1.
  // Adjusting state during render avoids fetching once with the stale page.
  const urlFilters = `${urlLabelId}|${dateFrom}|${dateTo}`;
  const [seenUrlFilters, setSeenUrlFilters] = useState(urlFilters);
  if (seenUrlFilters !== urlFilters) {
    setSeenUrlFilters(urlFilters);
    setLabelId(urlLabelId);
    setPage(1);
  }
  // The list and the CSV export share these, so the file holds the rows the
  // list shows across all of its pages.
  const filters = useMemo(() => {
    const active: TransactionExportFilters = {};
    if (accountId) active.accountId = accountId;
    if (categoryId) active.categoryId = categoryId;
    if (type) active.type = type;
    if (labelId) active.labelId = labelId;
    if (recurringId) active.recurringId = recurringId;
    if (dateFrom) active.dateFrom = dateFrom;
    if (dateTo) active.dateTo = dateTo;
    return active;
  }, [accountId, categoryId, type, labelId, recurringId, dateFrom, dateTo]);
  // Bumped to force a re-fetch after a mutation.
  const [reloadKey, setReloadKey] = useState(0);

  const accountName = useMemo(
    () => new Map(accounts.map((a) => [a._id, a.name])),
    [accounts],
  );
  const categoryName = useMemo(
    () => new Map(categories.map((c) => [c._id, c.name])),
    [categories],
  );
  // Archived labels stay in the map so historical rows keep their chip.
  const labelById = useMemo(
    () => new Map(labels.map((l) => [l._id, l])),
    [labels],
  );
  // Archived categories keep labeling their historical rows (the name map
  // above uses the full list) but are not offered for new activity.
  const activeCategories = useMemo(
    () => categories.filter((c) => !c.isArchived),
    [categories],
  );
  // When editing a transaction whose category has since been archived, keep
  // that one category selectable so the select doesn't render blank and
  // misrepresent the saved assignment (the backend allows keeping it — only
  // re-pointing a transaction at an archived category is rejected).
  const formCategories = useMemo(() => {
    if (!editing?.categoryId) return activeCategories;
    const current = categories.find((c) => c._id === editing.categoryId);
    return current?.isArchived
      ? [...activeCategories, current]
      : activeCategories;
  }, [activeCategories, categories, editing]);

  useEffect(() => {
    listCategories(true)
      .then(setCategories)
      .catch((err) =>
        showErrorToast(
          err instanceof Error ? err.message : 'Failed to load categories',
        ),
      );
  }, []);

  useEffect(() => {
    listLabels(true)
      .then(setLabels)
      .catch((err) =>
        showErrorToast(
          err instanceof Error ? err.message : 'Failed to load labels',
        ),
      );
  }, []);

  useEffect(() => {
    let cancelled = false;
    listTransactions({ ...filters, page, limit: PAGE_SIZE })
      .then((res) => {
        if (cancelled) return;
        setTransactions(res.data);
        setMeta(res.meta);
        setListError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : 'Failed to load transactions';
        setListError(message);
        showErrorToast(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page, filters, reloadKey]);

  async function afterMutation() {
    setShowCreate(false);
    setEditing(null);
    setReloadKey((k) => k + 1);
    // The write succeeded; if the follow-up balance refresh fails, say so
    // rather than silently showing stale balances.
    try {
      await refreshAccounts();
    } catch {
      showErrorToast('Saved, but balances may be out of date — refresh to update.');
    }
  }

  async function handleDelete() {
    if (!deleting) return;
    try {
      await deleteTransaction(deleting._id);
      showSuccessToast('Transaction deleted');
      setDeleting(null);
      await afterMutation();
    } catch (err) {
      showErrorToast(err instanceof Error ? err.message : 'Failed to delete');
    }
  }

  async function handleExportCsv() {
    setExporting(true);
    try {
      await downloadTransactionsCsv(filters, 'transactions.csv');
    } catch (err) {
      showErrorToast(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  }

  function signedAmount(t: Transaction): string {
    if (t.type === 'income') return `+${formatCents(t.amountCents)}`;
    if (t.type === 'expense') return `-${formatCents(t.amountCents)}`;
    return formatCents(t.amountCents);
  }

  const canAdd = accounts.length > 0;

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 md:px-8 md:py-10">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <h1 className="page-title">Transactions</h1>
        {!showCreate && !editing && !showImport && (
          <div className="flex flex-wrap gap-3">
            <button
              onClick={() => setShowImport(true)}
              disabled={!canAdd}
              title={canAdd ? '' : 'Create an account first'}
              className="btn-secondary"
            >
              Import CSV
            </button>
            <button
              onClick={handleExportCsv}
              disabled={exporting}
              className="btn-secondary"
            >
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
            <button
              onClick={() => setShowCreate(true)}
              disabled={!canAdd}
              title={canAdd ? '' : 'Create an account first'}
              className="btn-primary"
            >
              + Add transaction
            </button>
          </div>
        )}
      </div>

      {recurringId && (
        <div className="flex items-center justify-between gap-3 mb-4 px-4 py-2 rounded-md bg-accent-soft text-sm text-accent">
          <span>Showing transactions generated by one recurring schedule.</span>
          <button
            onClick={() => {
              setPage(1);
              // Strip the param (the source of truth) so the filter clears and
              // a reload/bookmark doesn't silently re-apply it.
              router.replace('/transactions');
            }}
            className="font-medium hover:underline whitespace-nowrap"
          >
            Clear filter
          </button>
        </div>
      )}

      {(dateFrom || dateTo) && (
        <p className="flex items-center justify-between gap-3 mb-4 px-4 py-2 rounded-md bg-accent-soft text-sm text-accent">
          <span>
            {/* The URL can carry anything. formatMonth throws on a month
                that is not YYYY-MM, so only a valid one gets a name. */}
            {isValidMonth(urlMonth)
              ? `Showing ${formatMonth(urlMonth)}`
              : 'Showing a custom range'}
          </span>
          <Link
            href={labelId ? `/transactions?labelId=${encodeURIComponent(labelId)}` : '/transactions'}
            className="font-medium hover:underline whitespace-nowrap"
          >
            Clear
          </Link>
        </p>
      )}

      {accountsError && (
        <p className="text-danger text-sm mb-4">
          Couldn’t load accounts: {accountsError}. Transactions may be incomplete.
        </p>
      )}

      {!canAdd && !accountsError && (
        <p className="text-sm text-muted mb-4">
          Create an account before recording transactions.
        </p>
      )}

      {(showCreate || editing) && (
        <div className="mb-6">
          <TransactionForm
            // Remount when the target changes: the form's field state
            // initializes from the transaction prop only on mount.
            key={editing?._id ?? 'new'}
            transaction={editing ?? undefined}
            accounts={accounts}
            categories={formCategories}
            labels={labels}
            onLabelCreated={(l) => setLabels((prev) => withLabel(prev, l))}
            onSaved={afterMutation}
            onCancel={() => {
              setShowCreate(false);
              setEditing(null);
            }}
          />
        </div>
      )}

      {showImport && (
        <div className="mb-6">
          <CsvImportWizard
            accounts={accounts}
            onImported={afterMutation}
            onCancel={() => setShowImport(false)}
          />
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-3 mb-4">
        <select
          aria-label="Filter by account"
          value={accountId}
          onChange={(e) => {
            setPage(1);
            setAccountId(e.target.value);
          }}
          className="input w-auto"
        >
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a._id} value={a._id}>
              {a.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by category"
          value={categoryId}
          onChange={(e) => {
            setPage(1);
            setCategoryId(e.target.value);
          }}
          className="input w-auto"
        >
          <option value="">All categories</option>
          {/* Rows can display archived categories, so the filter must offer
              them too — flagged to distinguish them from active ones. */}
          {categories.map((c) => (
            <option key={c._id} value={c._id}>
              {c.isArchived ? `${c.name} (archived)` : c.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by type"
          value={type}
          onChange={(e) => {
            setPage(1);
            setType(e.target.value as '' | TransactionType);
          }}
          className="input w-auto"
        >
          <option value="">All types</option>
          <option value="income">Income</option>
          <option value="expense">Expense</option>
          <option value="transfer">Transfer</option>
        </select>
        <select
          aria-label="Filter by label"
          value={labelId}
          onChange={(e) => {
            setPage(1);
            setLabelId(e.target.value);
          }}
          className="input w-auto"
        >
          <option value="">All labels</option>
          <option value={LABEL_FILTER_NONE}>Personal</option>
          <option value={LABEL_FILTER_ANY}>Any business label</option>
          {labels.map((l) => (
            <option key={l._id} value={l._id}>
              {l.isArchived ? `${l.name} (archived)` : l.name}
            </option>
          ))}
        </select>
      </div>

      {loading ? (
        <p className="text-muted">Loading transactions…</p>
      ) : listError ? (
        <p className="text-danger text-center py-8">
          Couldn’t load transactions: {listError}
        </p>
      ) : transactions.length === 0 ? (
        <p className="text-muted text-center py-8">No transactions found.</p>
      ) : (
        <ul className="space-y-2">
          {transactions.map((t) => (
            <li
              key={t._id}
              className="flex items-center justify-between border border-line rounded-md px-4 py-3 bg-surface"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <p className="font-medium truncate">
                    {t.type === 'transfer'
                      ? `Transfer: ${accountName.get(t.accountId) ?? '—'} → ${
                          accountName.get(t.transferAccountId ?? '') ?? '—'
                        }`
                      : t.payee || categoryName.get(t.categoryId ?? '') || '—'}
                  </p>
                  <LabelChip label={labelById.get(t.labelId ?? '')} />
                  <ReimbursementMarker reimbursement={t.reimbursement} />
                </div>
                <p className="text-xs text-muted">
                  {formatDate(t.date)} · {accountName.get(t.accountId) ?? '—'}
                  {t.type !== 'transfer' &&
                    t.categoryId &&
                    ` · ${categoryName.get(t.categoryId) ?? ''}`}
                </p>
              </div>
              <div className="flex items-center gap-4">
                <span
                  className={
                    t.type === 'expense'
                      ? 'font-semibold text-danger'
                      : t.type === 'income'
                        ? 'font-semibold text-accent'
                        : 'font-semibold'
                  }
                >
                  {signedAmount(t)}
                </span>
                <button
                  onClick={() => {
                    setShowCreate(false);
                    setEditing(t);
                  }}
                  className="text-sm text-ink-2 hover:underline"
                >
                  Edit
                </button>
                <button
                  onClick={() => setDeleting(t)}
                  className="text-sm text-danger hover:underline"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {meta && meta.totalPages > 1 && (
        <div className="flex items-center justify-center gap-4 mt-6">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1}
            className="btn-secondary px-3 py-1"
          >
            Previous
          </button>
          <span className="text-sm text-muted">
            Page {meta.page} of {meta.totalPages}
          </span>
          <button
            onClick={() => setPage((p) => p + 1)}
            disabled={!meta.hasNextPage}
            className="btn-secondary px-3 py-1"
          >
            Next
          </button>
        </div>
      )}

      <ConfirmDialog
        open={!!deleting}
        title="Delete transaction"
        message="Delete this transaction? The account balance will be adjusted."
        confirmLabel="Delete"
        onConfirm={handleDelete}
        onCancel={() => setDeleting(null)}
        destructive
      />
    </div>
  );
}
