import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import {
  sanitizeMultilineText,
  sanitizePlainText,
  stripControlCharacters,
  stripHtmlTags,
  truncateText,
} from './ai.guardrails.js';
import {
  aiOptionalPlainTextInputSchema,
  aiPlainTextInputSchema,
  containsUnsafeControlCharacters,
  parseAiJsonOutput,
  stripMarkdownCodeFences,
} from './ai.validation.js';
import { AiError } from './ai.errors.js';

test('shared AI input schema trims, enforces length and rejects control characters', () => {
  const schema = aiPlainTextInputSchema(10);
  assert.equal(schema.parse('  hello  '), 'hello');
  assert.equal(schema.parse('line one'), 'line one');
  assert.equal(schema.parse('line\none'), 'line\none');
  assert.throws(() => schema.parse('   '));
  assert.throws(() => schema.parse(''));
  assert.throws(() => schema.parse('12345678901'));
  assert.throws(() => schema.parse('hello\u0000world'));
  assert.throws(() => schema.parse(123));
});

test('shared optional AI input schema omits empty values and validates present ones', () => {
  const schema = aiOptionalPlainTextInputSchema(8);
  assert.equal(schema.parse('   '), undefined);
  assert.equal(schema.parse(undefined), undefined);
  assert.equal(schema.parse('  context  '), 'context');
  assert.throws(() => schema.parse('123456789'));
  assert.throws(() => schema.parse('bad\u0007value'));
  assert.equal(containsUnsafeControlCharacters('safe\n\ttext'), false);
  assert.equal(containsUnsafeControlCharacters('bad\u007ftext'), true);
});

test('model JSON parser strips markdown fences and validates strict output', () => {
  const schema = z.strictObject({
    keywords: z.string().min(1).max(20),
  });

  assert.deepEqual(parseAiJsonOutput('{"keywords":"ui kit"}', schema), {
    keywords: 'ui kit',
  });
  assert.deepEqual(
    parseAiJsonOutput('```json\n{"keywords":"ui kit"}\n```', schema),
    { keywords: 'ui kit' },
  );
  assert.equal(stripMarkdownCodeFences('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripMarkdownCodeFences('{"a":1}'), '{"a":1}');
});

test('model JSON parser rejects invalid, malformed, oversize and schema-invalid output', () => {
  const schema = z.strictObject({
    keywords: z.string().min(1).max(20),
  });
  const forbiddenPayload = '<script>secret payload</script>';

  const failingInputs = [
    '',
    '   ',
    'not json',
    '{"keywords":""}',
    '{"keywords":123}',
    '{"keywords":"ok","extra":true}',
    forbiddenPayload,
  ];

  for (const input of failingInputs) {
    assert.throws(
      () => parseAiJsonOutput(input, schema),
      (error: unknown) =>
        error instanceof AiError &&
        error.kind === 'invalid_output' &&
        !error.message.includes('secret payload'),
      `expected invalid_output for ${JSON.stringify(input)}`,
    );
  }

  assert.throws(
    () => parseAiJsonOutput('{"keywords":"ui kit"}', schema, { maxChars: 5 }),
    (error: unknown) => error instanceof AiError && error.kind === 'invalid_output',
  );
});

test('output sanitization strips HTML, scripts, control characters and caps length', () => {
  const dirty =
    '  <b>Hello</b>\n\t<script>alert("xss")</script>  <i>world</i>\u0000  ';
  assert.equal(sanitizePlainText(dirty, 100), 'Hello world');
  assert.equal(stripHtmlTags('<p>Hello <b>world</b></p>'), ' Hello  world  ');
  assert.equal(stripControlCharacters('a\u0000b\u007fc'), 'abc');

  assert.equal(sanitizePlainText('<p>abcdef</p>', 3), 'abc');
  assert.equal(sanitizePlainText('  a   b  ', 100), 'a b');
  assert.equal(sanitizePlainText('<!DOCTYPE html><!-- note -->Safe', 100), 'Safe');
});

test('multiline sanitization normalizes breaks and preserves bounded paragraphs', () => {
  assert.equal(
    sanitizeMultilineText('Line 1\r\n\r\n\r\nLine 2   with   spaces\r\n', 200),
    'Line 1\n\nLine 2 with spaces',
  );
  assert.equal(
    sanitizeMultilineText('  <p>First</p>\n\n\n\nSecond<script>bad()</script>  ', 200),
    'First\n\nSecond',
  );
  assert.equal(sanitizeMultilineText('abcdef', 4), 'abcd');
});

test('truncation does not split a UTF-16 surrogate pair', () => {
  assert.equal(truncateText('a😀b', 2), 'a');
  assert.equal(truncateText('a😀b', 4), 'a😀b');
  assert.equal(truncateText('abc', 0), '');
});
