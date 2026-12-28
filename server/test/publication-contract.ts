import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';

const schemas = new Ajv2020();
for (const name of ['changes.schema.json', 'publication.schema.json']) {
  const file = new URL(`../../shared/protocol/${name}`, import.meta.url);
  schemas.addSchema(JSON.parse(readFileSync(file, 'utf8')), name);
}
export function contract(name: string, value: unknown) {
  const validate = schemas.getSchema(`publication.schema.json#/$defs/${name}`)!;
  assert.ok(validate(value), JSON.stringify(validate.errors));
}
