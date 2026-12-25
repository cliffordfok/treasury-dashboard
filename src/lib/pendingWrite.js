export const WRITE_TIMEOUT_MS = 5000;

// Firestore applies a write to the local cache at once, but its promise settles
// only when the server answers, which never happens while the server cannot be
// reached. Resolves true once confirmed, false if still waiting after the
// timeout (the write stays queued), and rejects if the server refuses in time.
export const waitForWrite = (pending, timeoutMs = WRITE_TIMEOUT_MS) => {
  let timerId;
  const timeout = new Promise((resolve) => { timerId = setTimeout(() => resolve(false), timeoutMs); });
  return Promise.race([pending.then(() => true), timeout]).finally(() => clearTimeout(timerId));
};
