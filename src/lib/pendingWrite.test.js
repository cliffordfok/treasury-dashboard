import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WRITE_TIMEOUT_MS, waitForWrite } from './pendingWrite.js';

describe('waitForWrite', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('confirms a write the server accepts and stops its timer', async () => {
    await expect(waitForWrite(Promise.resolve())).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('passes on a refusal', async () => {
    await expect(waitForWrite(Promise.reject(new Error('denied')))).rejects.toThrow('denied');
  });

  it('stops waiting for a server that never answers', async () => {
    const result = waitForWrite(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(WRITE_TIMEOUT_MS);
    await expect(result).resolves.toBe(false);
  });
});
