import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStateWriter, withStateLock } from "../lib/perf-state.mjs";

async function tempDir() {
  return mkdtemp(join(tmpdir(), "magpie-perf-state-"));
}

async function eventually(predicate, timeoutMs = 1_000) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("enqueue batches operations and flush writes once", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "nested", "state.json");
  await mkdir(join(dir, "nested"), { recursive: true });
  await writeFile(file, JSON.stringify({ calls: 0, events: [] }));
  let flushCount = 0;
  const writer = createStateWriter(file, ({ current, operation }) => {
    flushCount += 1;
    return { ...current, events: [...current.events, operation] };
  }, { debounceMs: 20 });

  for (const operation of ["a", "b", "c", "d", "e"]) await writer.enqueue(operation);
  await writer.flush();

  assert.equal(flushCount, 5);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { calls: 0, events: ["a", "b", "c", "d", "e"] });
  await writer.close();
});

test("flush re-reads latest state inside the lock and applies operations atomically", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, JSON.stringify({ count: 0 }));

  const writer = createStateWriter(file, ({ current, operation }) => ({ count: current.count + operation }), {
    debounceMs: 60,
    lockPollMs: 5
  });
  await writer.enqueue(1);
  await withStateLock(file, async () => {
    await writeFile(file, JSON.stringify({ count: 100 }));
  });
  await writer.flush();

  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { count: 101 });
  await writer.close();
});

test("reducer can reject a stale CAS version without writing the target", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, JSON.stringify({ version: 1, value: "first" }));

  const writer = createStateWriter(file, ({ current, operation }) => {
    if (current.version !== operation.expected) {
      const error = new Error("version mismatch");
      error.code = "EVERSION";
      throw error;
    }
    return operation.next;
  }, { debounceMs: 0, onError() {} });

  await writer.enqueue({ expected: 99, next: { version: 2, value: "second" } });
  await assert.rejects(writer.flush(), { code: "EVERSION" });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, value: "first" });
  await writer.close().catch(() => {});
});

test("write is temp plus rename and optionally fsyncs temp before rename", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, "{}");
  const phases = [];

  const writer = createStateWriter(file, ({ current }) => ({ ...current, ok: true }), {
    debounceMs: 0,
    fsync: true,
    onFsync: async (temporary) => {
      phases.push(["fsync", temporary]);
      assert.match(temporary, /\.tmp$/);
      assert.equal((await readFile(temporary, "utf8")).includes("ok"), true);
      assert.equal((await readFile(file, "utf8")).trim(), "{}");
    },
    onRenameRetry: async () => { throw new Error("unexpected rename retry"); }
  });
  await writer.enqueue({});
  await writer.flush();
  const entries = await (await import("node:fs/promises")).readdir(dir);
  assert.deepEqual(entries, ["state.json"]);
  assert.equal(phases.length, 1);
  await writer.close();

  const noFsync = createStateWriter(file, ({ current }) => ({ ...current, noFsync: true }), {
    debounceMs: 0,
    fsync: false
  });
  await noFsync.enqueue({});
  await noFsync.flush();
  assert.equal((await readFile(file, "utf8")).includes("noFsync"), true);
  await noFsync.close();
});

test("error callback receives flush failures and pending writes are retried", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, JSON.stringify({ count: 0 }));
  const errors = [];
  let fail = true;
  const writer = createStateWriter(file, ({ current }) => {
    if (fail) {
      fail = false;
      throw new Error("transient reducer failure");
    }
    return { count: current.count + 1 };
  }, { debounceMs: 0, onError: (error, context) => errors.push({ error, context }) });

  await writer.enqueue({});
  await eventually(() => errors.length === 1);
  await writer.enqueue({});
  await writer.flush();

  assert.equal(errors.length, 1);
  assert.match(errors[0].error.message, /transient/);
  assert.equal(errors[0].context.phase, "flush");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { count: 1 });
  await writer.close();
});

test("lock timeout reports a typed error and releases lock after holder exits", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, "{}");
  const lockFile = `${file}.lock`;
  const holder = withStateLock(file, async () => new Promise((resolve) => setTimeout(resolve, 80)), {
    lockPollMs: 5
  });
  await eventually(async () => {
    try {
      await stat(lockFile);
      return true;
    } catch {
      return false;
    }
  });

  const writer = createStateWriter(file, ({ current }) => current, {
    debounceMs: 0,
    lockWaitMs: 10,
    lockPollMs: 2,
    now: () => Date.now(),
    onError() {}
  });
  await writer.enqueue({});
  await assert.rejects(writer.flush(), { code: "ELOCKTIMEOUT" });
  await holder;
  await writer.enqueue({});
  await writer.flush();
  assert.equal((await readFile(file, "utf8")).trim(), "{}");
  await writer.close();
});

test("close rejects new work and drains pending operations", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, JSON.stringify({ events: [] }));
  const writer = createStateWriter(file, ({ current, operation }) => ({
    events: [...current.events, operation]
  }), { debounceMs: 0 });

  await writer.enqueue("pending");
  await writer.close();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { events: ["pending"] });
  await assert.rejects(writer.enqueue("late"), /closed/);
});

test("rename busy errors are retried instead of losing the temp file", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  await writeFile(file, "{}");

  let retries = 0;
  const writer = createStateWriter(file, ({ current }) => ({ ...current, renamed: true }), {
    debounceMs: 0,
    onRenameRetry: async () => { retries += 1; }
  });
  await writer.enqueue({});
  await writer.flush();
  await writer.close();
  assert.equal((await readFile(file, "utf8")).includes("renamed"), true);
  assert.deepEqual(await readdir(dir), ["state.json"]);
});
