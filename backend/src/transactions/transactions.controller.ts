import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiProduces,
  ApiResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { finished, Readable } from 'stream';
import { TransactionsService } from './transactions.service';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import { QueryTransactionDto } from './dto/query-transaction.dto';
import { ExportTransactionsQueryDto } from './dto/export-transactions-query.dto';
import { ImportTransactionsDto } from './dto/import-transactions.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { HouseholdGuard } from '../households/guards/household.guard';
import { ParseObjectIdPipe } from '../common/pipes/parse-object-id.pipe';
import type { HouseholdRequest } from '../households/interfaces/household-request.interface';

@ApiTags('Transactions')
@ApiBearerAuth()
@Controller('transactions')
@UseGuards(JwtAuthGuard, HouseholdGuard)
export class TransactionsController {
  private readonly logger = new Logger(TransactionsController.name);

  constructor(private readonly transactionsService: TransactionsService) {}

  @Post()
  @ApiOperation({
    summary: 'Create a transaction (income, expense, or transfer)',
  })
  @ApiResponse({ status: 201, description: 'Transaction created' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  create(
    @Req() req: HouseholdRequest,
    @Body() createDto: CreateTransactionDto,
  ) {
    return this.transactionsService.create(
      req.household.householdId,
      req.household.memberId,
      createDto,
    );
  }

  @Post('import')
  @ApiOperation({
    summary: 'Bulk-import parsed CSV rows into an account',
    description:
      'Accepts parsed rows + a column mapping + target account. Parses amounts ' +
      'to integer cents, maps categories by name, skips duplicate rows, and ' +
      'adjusts the account balance once. Returns imported/skipped counts and ' +
      'per-row errors.',
  })
  @ApiResponse({ status: 201, description: 'Import result' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  import(
    @Req() req: HouseholdRequest,
    @Body() importDto: ImportTransactionsDto,
  ) {
    return this.transactionsService.importTransactions(
      req.household.householdId,
      req.household.memberId,
      importDto,
    );
  }

  @Get()
  @ApiOperation({ summary: "List the household's transactions" })
  @ApiResponse({ status: 200, description: 'Paginated list of transactions' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  findAll(@Req() req: HouseholdRequest, @Query() query: QueryTransactionDto) {
    return this.transactionsService.findAll(req.household.householdId, query);
  }

  // Declared above the :id route, which would otherwise match this path.
  @Get('export.csv')
  @ApiOperation({
    summary: 'Export the matching transactions as CSV',
    description:
      'Takes the same filters as the list, without page and limit, and ' +
      'returns every matching row, oldest first. The nine columns are Date, ' +
      'Payee, Category, Amount, Label, Reimbursement Status, Reimbursed Date, ' +
      'Notes and Account. Use labelId=any for every labeled row and ' +
      'labelId=none for personal rows. A label id matches that label only, ' +
      'not the labels under it. Amounts are negative for expenses and ' +
      'transfers and positive for income. The Payee cell of a transfer names ' +
      'the destination account. A text cell that starts with =, +, ' +
      '- or @ gets an apostrophe in front, so a spreadsheet does not run it ' +
      'as a formula.',
  })
  @ApiProduces('text/csv')
  @ApiResponse({
    status: 200,
    description:
      'CSV file. If reading fails partway, the connection drops before the ' +
      'response ends.',
  })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async exportCsv(
    @Req() req: HouseholdRequest,
    @Query() query: ExportTransactionsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { householdId } = req.household;
    const source = Readable.from(
      await this.transactionsService.exportCsv(householdId, query),
    );
    // Nest pipes the source into the response, and a pipe leaves its source
    // open when the client disconnects. Destroying it ends the generator, which
    // closes the cursor. finished() also fires if the client has already left.
    finished(res, () => source.destroy());
    return new StreamableFile(source, {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="transactions.csv"',
    }).setErrorHandler((error) => this.failExport(error, householdId, res));
  }

  // Replaces Nest's default handler, which ends a half-sent file as if it were
  // whole and otherwise puts the error message in the body.
  private failExport(error: Error, householdId: string, res: Response): void {
    this.logger.error(
      { householdId, err: error },
      'CSV export failed before it finished',
    );
    if (res.destroyed || res.headersSent) {
      // Dropping the connection is the only way left to tell the client that
      // the file is incomplete.
      res.destroy();
      return;
    }
    // Nest has already set the CSV headers.
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Disposition');
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      message: 'Internal server error',
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a transaction by ID' })
  @ApiResponse({ status: 200, description: 'Transaction found' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  findOne(
    @Req() req: HouseholdRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.transactionsService.findOne(req.household.householdId, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a transaction' })
  @ApiResponse({ status: 200, description: 'Transaction updated' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  update(
    @Req() req: HouseholdRequest,
    @Param('id', ParseObjectIdPipe) id: string,
    @Body() updateDto: UpdateTransactionDto,
  ) {
    return this.transactionsService.update(
      req.household.householdId,
      id,
      updateDto,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a transaction (reverses its balance effect)',
  })
  @ApiResponse({ status: 204, description: 'Transaction deleted' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Transaction not found' })
  remove(
    @Req() req: HouseholdRequest,
    @Param('id', ParseObjectIdPipe) id: string,
  ) {
    return this.transactionsService.remove(req.household.householdId, id);
  }
}
