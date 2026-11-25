import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { jsonSchemaToShape } from '../schema.js';

describe('jsonSchemaToShape', () => {
  it('marks required fields and leaves the rest optional', () => {
    const shape = jsonSchemaToShape({
      type: 'object',
      properties: {
        cmd: { type: 'string', description: 'command' },
        count: { type: 'integer' },
        flag: { type: 'boolean' },
      },
      required: ['cmd'],
    });
    assert.equal(shape.cmd?.isOptional(), false);
    assert.equal(shape.count?.isOptional(), true);
    assert.equal(shape.flag?.isOptional(), true);
    assert.deepEqual(shape.cmd?.parse('ls'), 'ls');
    assert.throws(() => shape.count?.parse(1.5));
  });

  it('returns an empty shape when the schema has no properties', () => {
    assert.deepEqual(jsonSchemaToShape({ type: 'object' }), {});
    assert.deepEqual(jsonSchemaToShape(undefined), {});
  });
});
