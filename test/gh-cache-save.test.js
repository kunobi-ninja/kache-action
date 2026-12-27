// A GitHub Actions cache entry is immutable. After a restore that matched the
// exact key, the post step skips the save instead of compressing the whole
// cache directory only to be rejected.
const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cache = require("@actions/cache");
const core = require("@actions/core");
const utils = require("../src/utils");

const originalSaveCache = cache.saveCache;
const originalRestoreCache = cache.restoreCache;
const originalSaveState = core.saveState;
const originalInfo = core.info;
const created = [];

afterEach(() => {
  cache.saveCache = originalSaveCache;
  cache.restoreCache = originalRestoreCache;
  core.saveState = originalSaveState;
  core.info = originalInfo;
  delete process.env["INPUT_CACHE-KEY-SALT"];
  delete process.env.KACHE_EFFECTIVE_CACHE_DIR;
  while (created.length) fs.rmSync(created.pop(), { recursive: true, force: true });
});

test("only a restore that matched the exact key makes the save redundant", () => {
  const key = "kache-v0.19.0-linux-x64-0123456789abcdef";
  assert.equal(utils.ghCacheSaveIsRedundant(key, key), true);
  // A restore-key (prefix) match restored an older entry: save the new key.
  assert.equal(utils.ghCacheSaveIsRedundant("kache-v0.19.0-linux-x64-fedcba9876543210", key), false);
  assert.equal(utils.ghCacheSaveIsRedundant("", key), false);
  assert.equal(utils.ghCacheSaveIsRedundant(undefined, key), false);
});

test("saveCache uploads nothing after an exact restore and saves otherwise", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-save-"));
  created.push(dir);
  process.env.KACHE_EFFECTIVE_CACHE_DIR = dir;
  const saved = [];
  cache.saveCache = async (paths, key) => {
    saved.push(key);
    return 1;
  };
  const { key } = await utils.buildCacheKey();

  await utils.saveCache(key);
  assert.deepEqual(saved, [], "an exact restore must not compress and upload again");

  await utils.saveCache(`${key}-older`);
  assert.deepEqual(saved, [key]);

  await utils.saveCache(undefined);
  assert.deepEqual(saved, [key, key]);
});

test("a salted key is recorded at setup and used by the save", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-save-"));
  created.push(dir);
  process.env.KACHE_EFFECTIVE_CACHE_DIR = dir;
  const state = {};
  const saved = [];
  core.saveState = (name, value) => { state[name] = value; };
  cache.restoreCache = async () => undefined;
  cache.saveCache = async (paths, key) => {
    saved.push(key);
    return 1;
  };

  await utils.restoreCache();
  assert.deepEqual(state, {}, "an unsalted key is computed again by the post step");

  process.env["INPUT_CACHE-KEY-SALT"] = "commit-a";
  await utils.restoreCache();
  const setupKey = state["gh-cache-key"];
  assert.match(setupKey, /-commit-a$/);

  // The key computed now differs, as after a build that changed Cargo.lock.
  process.env["INPUT_CACHE-KEY-SALT"] = "commit-b";
  await utils.saveCache(`${setupKey}-older`, setupKey);
  assert.deepEqual(saved, [setupKey]);

  await utils.saveCache(setupKey, setupKey);
  assert.deepEqual(saved, [setupKey], "a rerun that restored this key must not save again");
});

test("a save that @actions/cache reports as failed is not logged as saved", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-save-"));
  created.push(dir);
  process.env.KACHE_EFFECTIVE_CACHE_DIR = dir;
  const lines = [];
  core.info = (line) => lines.push(line);

  cache.saveCache = async () => -1;
  await utils.saveCache(undefined, "the-key");
  assert.deepEqual(lines, ["GitHub cache not saved with key: the-key (reason above)"]);

  lines.length = 0;
  cache.saveCache = async () => 7;
  await utils.saveCache(undefined, "the-key");
  assert.deepEqual(lines, ["GitHub cache saved with key: the-key"]);
});

// The real path resolution @actions/cache runs before tar: an exclusion only
// drops a path the list names, so the cache lists the kache directory's
// entries and leaves out incremental-seeds/.
test("the GitHub cache leaves out incremental seeds unless asked to keep them", async () => {
  const { resolvePaths } = require("@actions/cache/lib/internal/cacheUtils");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-paths-"));
  created.push(dir);
  fs.mkdirSync(path.join(dir, "store", "ab"), { recursive: true });
  fs.writeFileSync(path.join(dir, "store", "ab", "blob"), "x");
  fs.writeFileSync(path.join(dir, "index.db"), "x");
  fs.writeFileSync(path.join(dir, ".kache-layout"), "x");
  fs.mkdirSync(path.join(dir, "incremental-seeds", "locks"), { recursive: true });
  fs.writeFileSync(path.join(dir, "incremental-seeds", "locks", "aa.lock"), "");
  const workspace = process.env.GITHUB_WORKSPACE;
  process.env.GITHUB_WORKSPACE = dir;
  try {
    const names = async (keepSeeds) =>
      (await resolvePaths(utils.ghCachePaths(dir, keepSeeds))).map((p) => p.replace(/\\/g, "/")).sort();
    assert.deepEqual(await names(false), [".kache-layout", "index.db", "store"]);
    assert.deepEqual(await names(true), ["."]);
  } finally {
    if (workspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = workspace;
  }
});
