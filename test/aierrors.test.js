import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { aiErrorMessage } from '../lib/ai.js';

const err = (status, message) => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'x', message } }, message, new Headers());

test('Claude API failures become plain instructions', () => {
  assert.match(aiErrorMessage(err(401, 'invalid x-api-key')), /turned down the API key/);
  assert.match(aiErrorMessage(err(400, 'Your credit balance is too low to access the Anthropic API.')), /out of credit/);
  assert.match(aiErrorMessage(err(404, 'model: claude-x not found')), /model/);
  assert.match(aiErrorMessage(err(429, 'Number of request tokens has exceeded your per-minute rate limit')), /too many requests/);
  assert.match(aiErrorMessage(err(529, 'Overloaded')), /busy/);
  assert.match(aiErrorMessage(new Anthropic.APIConnectionError({ message: 'down' })), /could not reach Claude/);
  assert.equal(aiErrorMessage(new Error('database is down')), null, 'other errors are left alone');
});
