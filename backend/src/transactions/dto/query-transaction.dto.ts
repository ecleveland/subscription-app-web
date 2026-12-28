import {
  IsOptional,
  IsEnum,
  IsMongoId,
  IsDateString,
  IsBoolean,
  IsInt,
  Matches,
  Min,
  Max,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { TransactionType } from '../schemas/transaction.schema';
import { IsParseableDate } from '../../common/validation/is-parseable-date';
import { TransformBooleanParam } from '../../common/validation/transform-raw-value';
import {
  LABEL_FILTER_MESSAGE,
  LABEL_FILTER_PATTERN,
} from '../../labels/dto/label-filter';

export class QueryTransactionDto {
  @ApiPropertyOptional({ description: 'Filter by account' })
  @IsOptional()
  @IsMongoId()
  accountId?: string;

  @ApiPropertyOptional({ description: 'Filter by category' })
  @IsOptional()
  @IsMongoId()
  categoryId?: string;

  @ApiPropertyOptional({
    description: "Filter to a recurring schedule's materialized transactions",
  })
  @IsOptional()
  @IsMongoId()
  recurringId?: string;

  @ApiPropertyOptional({
    description:
      "Filter by business label: a label id, 'none' for personal records, or 'any' for every labeled record",
  })
  @IsOptional()
  @Matches(LABEL_FILTER_PATTERN, { message: LABEL_FILTER_MESSAGE })
  labelId?: string;

  @ApiPropertyOptional({ enum: TransactionType })
  @IsOptional()
  @IsEnum(TransactionType)
  type?: TransactionType;

  @ApiPropertyOptional({
    description: 'Only transactions on/after this date (ISO 8601)',
  })
  @IsOptional()
  @IsDateString()
  @IsParseableDate()
  dateFrom?: string;

  @ApiPropertyOptional({
    description:
      'Only transactions on or before this date (ISO 8601). A date-only value such as 2026-02-28 covers that whole UTC day.',
  })
  @IsOptional()
  @IsDateString()
  @IsParseableDate()
  dateTo?: string;

  @ApiPropertyOptional({ description: 'Filter by cleared status' })
  @IsOptional()
  // Reads the raw pre-coercion value: under the global pipe's
  // enableImplicitConversion, a bare value-based transform sees "false" already
  // coerced to boolean true, inverting ?cleared=false (VEG-475).
  @TransformBooleanParam
  @IsBoolean()
  cleared?: boolean;

  @ApiPropertyOptional({ description: 'Page number (1-indexed)', minimum: 1 })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({
    description: 'Results per page (0 = all)',
    minimum: 0,
    maximum: 100,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  limit?: number;
}
