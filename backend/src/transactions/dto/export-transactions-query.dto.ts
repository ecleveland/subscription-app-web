import { OmitType } from '@nestjs/swagger';
import { QueryTransactionDto } from './query-transaction.dto';

// The list filters without pagination, because an export is always the whole
// result. The global ValidationPipe rejects page and limit with a 400.
export class ExportTransactionsQueryDto extends OmitType(QueryTransactionDto, [
  'page',
  'limit',
] as const) {}
