import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_BATCH = 64;
const DEFAULT_LOCK_STALE_MS = 10_000;
const DEFAULT_LOCK_WAIT_MS = 5_000;
const DEFAULT_LOCK_POLL_MS = 25;
const RENAME_RETRY_MS = 15;

function isErrno(error, code) {
  return Boolean(error && error.code === code);
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrno(error, "EPERM") ? true : false;
  }
}

function normalizeOptions(options = {}) {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const maxBatch = options.maxBatch ?? DEFAULT_MAX_BATCH;
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new TypeError("debounceMs must be a non-negative finite number");
  }
  if (!Number.isInteger(maxBatch) || maxBatch < 1) {
    throw new TypeError("maxBatch must be a positive integer");
  }
  return {
    debounceMs,
    maxBatch,
    fsync: options.fsync !== false,
    onError: typeof options.onError === "function" ? options.onError : null,
    lockStaleMs: options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    lockWaitMs: options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
    lockPollMs: options.lockPollMs ?? DEFAULT_LOCK_POLL_MS,
    now: typeof options.now === "function" ? options.now : Date.now,
    schedule: typeof options.schedule === "function" ? options.schedule : delay,
    clone: typeof options.clone === "function" ? options.clone : structuredClone
  };
}

function parseState(text) {
  if (!text) return undefined;
  return JSON.parse(text);
}

function withTimeout(signal, timeoutMs, run) {
  if (!signal) return { signal: undefined, operation: run, release() {} };
  if (signal.aborted) return { signal, release() {} };
  const controller = new AbortController();
  const forward = () => controller.abort(signal.reason);
  signal.addEventListener("abort", forward, { once: true });
  let timer;
  if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
    timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    operation: run,
    release() {
      signal.removeEventListener("abort", forward);
      if (timer) clearTimeout(timer);
    }
  };
}

async function acquireLock(lockFile, options, signal) {
  const started = options.now();
  for (;;) {
    let handle;
    try {
      handle = await open(lockFile, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: options.now() }));
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(lockFile).catch(() => {});
        throw error;
      }
      await handle.close();
      return async () => {
        await unlink(lockFile).catch((error) => {
          if (!isErrno(error, "ENOENT")) throw error;
        });
      };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }

    let abandoned = false;
    try {
      const info = await stat(lockFile);
      let owner;
      try {
        owner = JSON.parse(await readFile(lockFile, "utf8")).pid;
      } catch {}
      const alive = isAlive(owner);
      const age = options.now() - info.mtimeMs;
      abandoned = alive === false
        || (alive === undefined && age > options.lockStaleMs)
        || (alive === true && age > options.lockStaleMs * 30);
      if (abandoned) await unlink(lockFile);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
    if (abandoned) continue;
    if (options.now() - started > options.lockWaitMs) {
      throw Object.assign(new Error(`timed out acquiring state lock: ${lockFile}`), { code: "ELOCKTIMEOUT" });
    }
    await options.schedule(options.lockPollMs, undefined, { signal });
  }
}

async function writeAtomic(file, value, options, hooks = {}) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const started = options.now();
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    if (options.fsync) {
      if (hooks.onFsync) await hooks.onFsync(temporary);
      else await handle.sync();
    }
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await handle.close();

  for (;;) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      if (!isErrno(error, "EBUSY") && !isErrno(error, "EPERM")) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      if (hooks.onRenameRetry) await hooks.onRenameRetry(temporary, error);
      if (options.now() - started > 30_000) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      await delay(RENAME_RETRY_MS);
    }
  }
}

export function createStateWriter(file, reducer, options = {}) {
  if (typeof file !== "string" || !file) throw new TypeError("file must be a non-empty string");
  if (typeof reducer !== "function") throw new TypeError("reducer must be a function");
  const config = normalizeOptions(options);
  const lockFile = options.lockFile || `${file}.lock`;
  let queue = [];
  let timer = null;
  let running = null;
  let drainWaiters = [];
  let closed = false;
  let closing = null;
  let lastFailure = null;

  function notify(error, context) {
    lastFailure = error;
    if (config.onError) {
      try {
        config.onError(error, context);
      } catch (callbackError) {
        queueMicrotask(() => { throw callbackError; });
      }
      return;
    }
    queueMicrotask(() => { throw error; });
  }

  function flushNow(signal) {
    if (running) return running;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (queue.length === 0) return Promise.resolve();

    const batch = queue;
    queue = [];
    const scoped = withTimeout(signal, config.lockWaitMs + 2_000, async () => {
      let release = async () => {};
      let current;
      try {
        release = await acquireLock(lockFile, config, scoped.signal);
        let text = "";
        try {
          text = await readFile(file, "utf8");
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
        current = parseState(text);
        let next = current;
        for (let index = 0; index < batch.length; index += 1) {
          next = await reducer({
            current: next,
            committed: current,
            operation: batch[index].operation,
            operations: batch.map((entry) => entry.operation),
            index,
            file
          });
        }
        if (next === undefined || next === null) {
          await unlink(file).catch((error) => {
            if (!isErrno(error, "ENOENT")) throw error;
          });
          return;
        }
        await writeAtomic(file, next, config, options);
      } finally {
        await release();
      }
    });
    const scopedSignal = scoped.signal;

    running = Promise.resolve().then(() => scoped.operation()).finally(() => {
      running = null;
      scoped.release();
      if (!queue.length) settleWaiters(lastFailure);
    });
    running.catch(() => {});
    return running;
  }

  function scheduleFlush() {
    if (timer || running || closed) return;
    timer = setTimeout(() => {
      timer = null;
      const pending = flushNow();
      pending.catch((error) => {
        notify(error, { file, phase: "flush" });
      });
    }, config.debounceMs);
    timer.unref?.();
  }

  function settleWaiters(error) {
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const waiter of waiters) error ? waiter.reject(error) : waiter.resolve();
  }

  async function drain() {
    if (running) {
      try {
        await running;
      } catch (error) {
        notify(error, { file, phase: "flush" });
      }
    }
    while (queue.length > 0) {
      if (lastFailure) break;
      try {
        await flushNow();
      } catch (error) {
        notify(error, { file, phase: "flush" });
        throw error;
      }
    }
  }

  const writer = {
    file,
    enqueue(operation) {
      if (closed || closing) return Promise.reject(new Error("state writer is closed"));
      if (queue.length >= config.maxBatch) {
        return Promise.reject(Object.assign(new Error(`state batch limit exceeded: ${config.maxBatch}`), { code: "EBATCHFULL" }));
      }
      const cloned = config.clone(operation);
      queue.push({ operation: cloned });
      scheduleFlush();
      return Promise.resolve();
    },
    async flush(options = {}) {
      await drain();
      if (queue.length > 0) await flushNow(options.signal);
      if (running) await running;
    },
    async close(options = {}) {
      if (closing) return closing;
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      closing = (async () => {
        try {
          await drain();
          if (!lastFailure) await flushNow(options.signal);
          if (running) await running;
        } finally {
          queue = [];
          settleWaiters(undefined);
        }
      })();
      return closing;
    },
    get pending() {
      return queue.length;
    },
    get flushing() {
      return Boolean(running);
    },
    whenIdle() {
      if (!running && queue.length === 0) return Promise.resolve();
      return new Promise((resolve, reject) => drainWaiters.push({ resolve, reject }));
    }
  };

  return writer;
}

export async function withStateLock(file, run, options = {}) {
  const config = normalizeOptions(options);
  const release = await acquireLock(config.lockFile || `${file}.lock`, config);
  try {
    return await run();
  } finally {
    await release();
  }
}

export const perfState = { createStateWriter, withStateLock };
export default perfState;
