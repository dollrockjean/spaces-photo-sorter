import test from 'node:test';
import assert from 'node:assert/strict';
import { signInMessage } from '../drive.js';
import { config } from '../config.js';

test('blocked pop-up gets a plain fix', () => {
  assert.match(signInMessage({ type: 'popup_failed_to_open' }), /Allow pop-ups/);
});

test('closed pop-up asks to sign in again', () => {
  assert.match(signInMessage({ type: 'popup_closed' }), /closed/);
});

test('unknown errors keep Google\'s words or fall back', () => {
  assert.equal(signInMessage({ type: 'unknown', message: 'boom' }), 'boom');
  assert.match(signInMessage(undefined), /did not finish/);
});

test('client ID is a public web client ID, not a secret', () => {
  assert.equal(typeof config.CLIENT_ID, 'string');
  if (config.CLIENT_ID) assert.match(config.CLIENT_ID, /^[\w-]+\.apps\.googleusercontent\.com$/);
  assert.equal(Object.keys(config).some((k) => /secret|api_?key/i.test(k)), false);
});
