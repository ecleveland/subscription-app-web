import { buildMessage, ValidateBy, ValidationOptions } from 'class-validator';

/**
 * Reject a date string that new Date() cannot parse. @IsDateString accepts all
 * of ISO 8601, including forms JavaScript turns into an Invalid Date, such as
 * 20260101, 2026-W05 and 2026-06-15T10. Use it next to @IsDateString, because
 * new Date() also parses text that is not ISO 8601.
 */
export function IsParseableDate(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isParseableDate',
      validator: {
        validate: (value: unknown): boolean =>
          typeof value === 'string' && !Number.isNaN(new Date(value).getTime()),
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property must be a date such as 2026-06-15 or 2026-06-15T10:00:00.000Z`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}
