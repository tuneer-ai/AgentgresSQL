import { describe, expect, it } from 'vitest';
import { errorMessage } from '../src/errors.js';

describe('errorMessage', () => {
  it('is an error\'s message', () => {
    expect(errorMessage(new Error('disk full'))).toBe('disk full');
    expect(errorMessage(new TypeError('bad'))).toBe('bad');
  });

  it('is the thrown value itself when it has no message', () => {
    expect(errorMessage('timed out')).toBe('timed out');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage({ code: 'E1' })).toBe('[object Object]');
  });

  it('takes a message from an object that is not an Error', () => {
    expect(errorMessage({ message: 'from a worker' })).toBe('from a worker');
  });

  it('does not throw on null or undefined', () => {
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(undefined)).toBe('undefined');
  });

  it('keeps an empty message empty', () => {
    expect(errorMessage(new Error(''))).toBe('');
  });
});
