import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export class ContractValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super('Payload does not match the required contract.');
    this.name = 'ContractValidationError';
    this.issues = issues;
  }
}

export function parseContract<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (Value.Check(schema, value)) return value;

  const issues = [...Value.Errors(schema, value)].slice(0, 10).map((error) => {
    const location = error.path === '' ? '$' : error.path;
    return `${location}: ${error.message}`;
  });
  throw new ContractValidationError(issues);
}
