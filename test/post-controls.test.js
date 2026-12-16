const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DIST_SAVE = path.join(__dirname, "..", "dist", "save", "index.js");

test("save-cache and job-summary opt-outs affect the shipped post action", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-post-"));
  const summaryPath = path.join(dir, "summary.md");

  try {
    const result = spawnSync(process.execPath, [DIST_SAVE], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        KACHE_CACHE_DIR: dir,
        GITHUB_STEP_SUMMARY: summaryPath,
        "STATE_s3-configured": "false",
        "STATE_gh-cache": "true",
        "STATE_save-cache": "false",
        "INPUT_PR-COMMENT": "false",
        "INPUT_JOB-SUMMARY": "false",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Cache saving disabled \(save-cache: false\)/);
    assert.match(result.stdout, /Job summary disabled \(job-summary: false\)/);
    assert.equal(fs.existsSync(summaryPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the post action removes a runtime directory it created", () => {
  // The derived runtime directory lives under /tmp, not RUNNER_TEMP, so the
  // runner never cleans it; left behind, one accumulates per job on
  // self-hosted hosts.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-post-"));
  const runtime = path.join(dir, "runtime");
  fs.mkdirSync(runtime);
  fs.writeFileSync(path.join(runtime, "daemon.log"), "");

  try {
    const result = spawnSync(process.execPath, [DIST_SAVE], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        KACHE_CACHE_DIR: dir,
        KACHE_RUNTIME_DIR: runtime,
        "STATE_runtime-dir-owned": runtime,
        "STATE_save-cache": "false",
        "INPUT_PR-COMMENT": "false",
        "INPUT_JOB-SUMMARY": "false",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(runtime), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "the post action stops the job's daemon once, before the GitHub cache save",
  { skip: process.platform === "win32" },
  () => {
    // kunobi-ninja/kache-action#45: a daemon the build started kept writing
    // to the store while tar packed it, and Windows tar refused the save.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-post-"));
    const bin = path.join(dir, "bin");
    const calls = path.join(dir, "calls.log");
    const runtime = path.join(dir, "runtime");
    fs.mkdirSync(bin);
    fs.mkdirSync(runtime);
    fs.mkdirSync(path.join(dir, "store"));
    fs.writeFileSync(
      path.join(bin, "kache"),
      `#!/bin/sh\necho "$*" >> "${calls}"\n`,
      { mode: 0o755 },
    );

    try {
      const result = spawnSync(process.execPath, [DIST_SAVE], {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          KACHE_CACHE_DIR: dir,
          KACHE_RUNTIME_DIR: runtime,
          "STATE_runtime-dir-owned": runtime,
          "STATE_s3-configured": "false",
          "STATE_gh-cache": "true",
          "INPUT_PR-COMMENT": "false",
          "INPUT_JOB-SUMMARY": "false",
        },
      });

      assert.equal(result.status, 0, result.stderr);
      const stop = result.stdout.indexOf("Stopping job-scoped kache daemon");
      const save = result.stdout.indexOf("Saving cache to GitHub Actions cache");
      assert.ok(stop >= 0 && save > stop, result.stdout);
      const stops = fs
        .readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line === "daemon stop");
      assert.equal(stops.length, 1);
      assert.equal(fs.existsSync(runtime), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("the post action leaves a caller's runtime directory alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kache-post-"));
  const runtime = path.join(dir, "runtime");
  fs.mkdirSync(runtime);

  try {
    const result = spawnSync(process.execPath, [DIST_SAVE], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        KACHE_CACHE_DIR: dir,
        KACHE_RUNTIME_DIR: runtime,
        "STATE_save-cache": "false",
        "INPUT_PR-COMMENT": "false",
        "INPUT_JOB-SUMMARY": "false",
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(runtime), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
