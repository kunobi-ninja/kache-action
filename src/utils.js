// @actions/exec.exec() uses child_process.execFile internally (not shell exec).
// Arguments are passed as an array, so there is no command injection risk.
const cache = require("@actions/cache");
const core = require("@actions/core");
const actionsExec = require("@actions/exec");
const glob = require("@actions/glob");
const github = require("@actions/github");
const tc = require("@actions/tool-cache");
const crypto = require("crypto");
const childProcess = require("node:child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

/** Heading text emitted by `kache report --format github`; the JS guard and the
 *  per-job heading label both key off this literal, so keep them in sync. */
const REPORT_HEADING = "kache build cache";

/** Map an explicit OS+arch to a Rust target triple. Pure — no `os` access — so
 *  it is unit-testable for every platform, not just the host's. */
function getTargetFor(platform, arch) {
  if (platform === "linux" && arch === "x64")
    return "x86_64-unknown-linux-musl";
  if (platform === "linux" && arch === "arm64")
    return "aarch64-unknown-linux-musl";
  if (platform === "darwin" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "win32" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "win32" && arch === "arm64")
    return "aarch64-pc-windows-msvc";

  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

/** Map the runner's OS+arch to a Rust target triple. */
function getTarget() {
  return getTargetFor(os.platform(), os.arch());
}

/** The kache executable filename for a platform (`.exe` on Windows). */
function binaryName(platform) {
  return platform === "win32" ? "kache.exe" : "kache";
}

/** Fetch latest release tag from kunobi-ninja/kache that has binary assets.
 *  Skips releases where binaries haven't been uploaded yet (e.g. a tag was
 *  just pushed and the release build is still in progress). */
async function getLatestVersion(token, octokit = github.getOctokit(token)) {
  try {
    const { data: releases } = await octokit.rest.repos.listReleases({
      owner: "kunobi-ninja",
      repo: "kache",
      per_page: 5,
    });
    for (const release of releases) {
      if (release.draft || release.prerelease) continue;
      if (release.assets && release.assets.length > 0) {
        return release.tag_name;
      }
    }
    return null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/** Verify a buffer's SHA256 against a `.sha256` file's contents (format:
 *  "<hash>  <filename>"). Pure — no fs/network — so the supply-chain integrity
 *  check is unit-testable. Returns the verified hash; throws on mismatch. */
function verifyChecksum(buffer, shaFileContents, name) {
  const expectedHash = shaFileContents.trim().split(/\s+/)[0];
  const actualHash = crypto.createHash("sha256").update(buffer).digest("hex");
  if (actualHash !== expectedHash) {
    throw new Error(
      `SHA256 mismatch for ${name}: expected ${expectedHash}, got ${actualHash}`,
    );
  }
  return actualHash;
}

/** Release-asset filename for a target. Windows builds ship as `.zip`, every
 *  other platform as `.tar.gz`. Pure — unit-testable. */
function assetName(target) {
  const ext = target.includes("windows") ? "zip" : "tar.gz";
  return `kache-${target}.${ext}`;
}

/** Download binary archive (tarball or zip) and verify SHA256 checksum */
async function downloadAndVerify(version, target) {
  const base = `https://github.com/kunobi-ninja/kache/releases/download/${version}`;
  const archiveName = assetName(target);
  const archiveUrl = `${base}/${archiveName}`;
  const shaUrl = `${archiveUrl}.sha256`;

  core.info(`Downloading ${archiveUrl}`);
  const archivePath = await tc.downloadTool(archiveUrl);

  core.info(`Downloading checksum ${shaUrl}`);
  const shaPath = await tc.downloadTool(shaUrl);

  verifyChecksum(
    fs.readFileSync(archivePath),
    fs.readFileSync(shaPath, "utf8"),
    archiveName,
  );
  core.info("Checksum verified");

  return archivePath;
}

/** Run a kache CLI command, returning stdout.
 *  Uses @actions/exec which calls execFile (array args, no shell injection). */
async function runKache(args) {
  let stdout = "";
  let stderr = "";
  const exitCode = await actionsExec.exec("kache", args, {
    listeners: {
      stdout: (data) => {
        stdout += data.toString();
      },
      stderr: (data) => {
        stderr += data.toString();
      },
    },
    ignoreReturnCode: true,
  });
  if (exitCode !== 0) {
    core.warning(`kache ${args.join(" ")} exited with code ${exitCode}`);
    if (stderr) core.warning(stderr);
  }
  return stdout;
}

/** With `strict: true`, every warning the action prints also fails the step,
 *  so a CI job sees when kache and the action stop agreeing. Wraps
 *  `warning` on the shared core module and returns the check to run last. */
function strictMode(coreModule = core) {
  if (!/^true$/i.test(coreModule.getInput("strict").trim())) return () => {};
  const warnings = [];
  const warning = coreModule.warning;
  coreModule.warning = (message, properties) => {
    warnings.push(message instanceof Error ? message.message : String(message));
    return warning.call(coreModule, message, properties);
  };
  return () => {
    if (warnings.length > 0) {
      coreModule.setFailed(`strict: the action warned ${warnings.length} time(s): ${warnings.join(" | ")}`);
    }
  };
}

/** Check if S3 is configured */
function isS3Configured() {
  return !!core.getInput("s3-bucket");
}

/** Check if GitHub Actions cache should be used */
function useGitHubCache(nodeCacheEnabled = isNodeCacheEnabled()) {
  return (
    !nodeCacheEnabled &&
    !isS3Configured() &&
    core.getInput("github-cache") === "true"
  );
}

/** A persistent node cache is safe only when runner placement and the mount
 * enforce a trust boundary. This fork check is defense in depth. */
function isNodeCacheEnabled() {
  return core.getInput("node-cache").trim().toLowerCase() === "true";
}

function isForkPullRequest() {
  const pullRequest = github.context.payload?.pull_request;
  if (!pullRequest) return false;
  if (pullRequest.head?.repo?.fork === true) return true;
  const head = pullRequest.head?.repo?.full_name;
  const base = pullRequest.base?.repo?.full_name;
  return Boolean(head && base && head !== base);
}

/** Cache/distribution wrappers the `cc` crate recognizes at the head of a
 *  CC value. A user who put one there has their own caching stack: wrapping
 *  it again ("kache sccache cc") would stack two caches — leave it alone. */
const FOREIGN_CC_WRAPPERS =
  /^(?:ccache|distcc|sccache|icecc|cachepot|buildcache)(?:\.exe)?(?:\s|$)/i;

/** Prefix a C/C++ compiler command with kache, without double-wrapping and
 *  without stacking onto a foreign cache wrapper. Returns null when the
 *  value must be left untouched. */
function wrapCppCompiler(command, fallback) {
  const compiler = (command || "").trim() || fallback;
  if (/^kache(?:\.exe)?(?:\s|$)/i.test(compiler)) return compiler;
  if (FOREIGN_CC_WRAPPERS.test(compiler)) return null;
  return `kache ${compiler}`;
}

/** The runner's own Rust target triple, used to scope CC_<triple> so a
 *  wrapper never displaces cc-rs's compiler choice for any other target. */
function hostTargetTriple(platform, arch) {
  const cpu = arch === "arm64" ? "aarch64" : "x86_64";
  if (platform === "win32") return `${cpu}-pc-windows-msvc`;
  if (platform === "darwin") return `${cpu}-apple-darwin`;
  return `${cpu}-unknown-linux-gnu`;
}

/** Try the PATH compiler first, then the Clang tools installed with Visual
 * Studio. A version string alone cannot tell whether Clang can use the
 * selected MSVC headers. Never run a probe through a shell. */
function findWindowsClang(env, arch, spawn = childProcess.spawnSync) {
  const win = path.win32;
  const run = (file, args) =>
    spawn(file, args, { env, encoding: "utf8", timeout: 10000, windowsHide: true });
  const where = win.join(env.SystemRoot || "C:\\Windows", "System32", "where.exe");
  const onPath = run(where, ["$PATH:clang-cl.exe"])
    .stdout?.split(/\r?\n/)[0]?.trim();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kache-clang-probe-"));
  try {
    const source = path.join(scratch, "probe.cpp");
    fs.writeFileSync(source, "#include <cstddef>\n");
    const triple = hostTargetTriple("win32", arch);
    const probeArgs = [
      `--target=${triple}`, "/nologo", "/c", source,
      `/Fo${path.join(scratch, "probe.obj")}`,
    ];
    const usable = (compiler) =>
      compiler &&
      win.isAbsolute(compiler) &&
      run(compiler, probeArgs).status === 0;
    if (usable(onPath)) return { path: onPath, onPath: true };

    const vcDir = env.VCINSTALLDIR || findVisualStudioVcDir(env, run);
    if (!vcDir) return undefined;

    const llvm = win.join(vcDir, "Tools", "Llvm");
    const candidates = [
      win.join(llvm, arch, "bin", "clang-cl.exe"),
      win.join(llvm, "bin", "clang-cl.exe"),
    ];
    const bundled = candidates.find((compiler) => compiler !== onPath && usable(compiler));
    if (bundled) return { path: bundled, onPath: false };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function findVisualStudioVcDir(env, run) {
  const installers = env["ProgramFiles(x86)"] || env.ProgramFiles;
  if (!installers) return undefined;
  const win = path.win32;
  const vswhere = win.join(installers, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const result = run(vswhere, [
    "-latest", "-products", "*",
    "-requires", "Microsoft.VisualStudio.Component.VC.Llvm.Clang",
    "-property", "installationPath",
  ]);
  const install = result.stdout?.trim();
  if (result.status === 0 && install) return win.join(install, "VC");
}

/** Resolve the environment exported by the opt-in C/C++ cache mode.
 *
 *  A bare CC applies to EVERY target, so it replaces the cross compiler
 *  cc-rs would have picked with the host one, and the build fails on the
 *  first target-specific flag (kunobi-ninja/kache#823). Nothing here may
 *  set a bare CC unless the user set one first.
 *
 *  On Unix nothing needs setting at all: cc-rs recognises kache in its
 *  RUSTC_WRAPPER accelerator list (cc >= 1.2.66) and applies it as the
 *  compiler wrapper AFTER choosing the compiler, so cross targets keep
 *  their own toolchain and still compile through kache.
 *
 *  Windows is the exception: without CC, cc-rs selects MSVC `cl.exe`,
 *  which kache does not support. When Clang passes the toolchain check,
 *  limit the override to the runner's own triple. */
function getCppCompilerEnv(
  platform,
  env = process.env,
  arch = os.arch(),
  selectClang = findWindowsClang,
) {
  const explicitCc = (env.CC || "").trim();
  const explicitCxx = (env.CXX || "").trim();

  // An explicitly configured compiler is the user's choice of toolchain,
  // including which target it builds for. Wrap it where it stands — and
  // ONLY the ones the user actually set: fabricating the missing one as a
  // bare default would reintroduce the cross-target override this function
  // exists to avoid (kunobi-ninja/kache#823). A value already headed by a
  // foreign cache wrapper (sccache, ccache, …) is the user's own caching
  // stack and is left untouched.
  const out = {};
  if (explicitCc || explicitCxx) {
    const cc = explicitCc ? wrapCppCompiler(explicitCc, "cc") : null;
    const cxx = explicitCxx ? wrapCppCompiler(explicitCxx, "c++") : null;
    if (cc) out.CC = cc;
    if (cxx) out.CXX = cxx;
  } else if (platform === "win32") {
    const triple = hostTargetTriple(platform, arch);
    const scoped = triple.replace(/-/g, "_");
    const configured = ["CC", "CXX"].some((name) =>
      [`${name}_${triple}`, `${name}_${scoped}`, `HOST_${name}`, `TARGET_${name}`]
        .some((key) => env[key]?.trim()),
    );
    if (!configured) {
      const compiler = selectClang(env, arch);
      if (compiler) {
        // Keep the existing wrapper for the PATH compiler so older cc
        // releases still cache it. For the VS fallback, cc takes the full
        // path as one argument and uses RUSTC_WRAPPER (cc >= 1.2.66).
        const command = compiler.onPath ? "kache clang-cl" : compiler.path;
        out[`CC_${scoped}`] = command;
        out[`CXX_${scoped}`] = command;
      }
    }
  }
  // `CC_KNOWN_WRAPPER_CUSTOM` teaches older `cc` versions to split a
  // "kache <compiler>" value into wrapper + compiler (current versions
  // know kache natively). It is a single user-owned slot: set it only
  // when this function actually emitted a kache-prefixed value, and never
  // over a value the user already put there.
  const emittedKacheValue = Object.values(out).some((v) =>
    /^kache(?:\.exe)?\s/i.test(v),
  );
  if (emittedKacheValue && !(env.CC_KNOWN_WRAPPER_CUSTOM || "").trim()) {
    out.CC_KNOWN_WRAPPER_CUSTOM = "kache";
  }
  return out;
}

/** CMake compiler-launcher exports for the opt-in C/C++ cache mode.
 *
 *  The `cmake` crate asks `cc` for a Tool but passes only the tool's path as
 *  CMAKE_<LANG>_COMPILER — the wrapper is dropped, so the RUSTC_WRAPPER
 *  route never reaches CMake-built dependencies (openssl-sys, zstd-sys, …).
 *  CMake >= 3.17 initializes these from the environment on first configure;
 *  the launcher runs `<kache> <compiler> <args>` AFTER CMake's own compiler
 *  selection, so cross toolchains are untouched. A launcher the user
 *  already configured (sccache, ccache, an explicitly empty one) wins. */
function getCmakeLauncherEnv(kacheBin, env = process.env) {
  const out = {};
  if (env.CMAKE_C_COMPILER_LAUNCHER === undefined) {
    out.CMAKE_C_COMPILER_LAUNCHER = kacheBin;
  }
  if (env.CMAKE_CXX_COMPILER_LAUNCHER === undefined) {
    out.CMAKE_CXX_COMPILER_LAUNCHER = kacheBin;
  }
  return out;
}

/** Resolve the kache cache dir for an explicit platform/env/home. Mirrors
 *  kache's `dirs::cache_dir().join("kache")`. Pure — unit-testable per platform.
 *  - macOS: ~/Library/Caches/kache
 *  - Windows: %LOCALAPPDATA%\kache (fallback ~/AppData/Local)
 *  - Linux/other: ~/.cache/kache */
function getCacheDirFor(platform, env, home) {
  if (env.KACHE_CACHE_DIR) return env.KACHE_CACHE_DIR;
  if (platform === "darwin")
    return path.join(home, "Library", "Caches", "kache");
  if (platform === "win32")
    return path.join(
      env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
      "kache",
    );
  return path.join(home, ".cache", "kache");
}

/** Get the kache local cache directory. An action input takes precedence over
 *  KACHE_CACHE_DIR so the selected path can be exported consistently to kache. */
function getCacheDir() {
  if (process.env.KACHE_EFFECTIVE_CACHE_DIR) {
    return process.env.KACHE_EFFECTIVE_CACHE_DIR;
  }
  const input = core.getInput("cache-dir");
  if (input) return input;
  return getCacheDirFor(os.platform(), process.env, os.homedir());
}

/** Whether a file created in `fromDir` can be hardlinked into `toDir`:
 *  "ok", "cross-mount" when link(2) fails with EXDEV, or "unknown" when the
 *  probe could not run or failed for another reason. Linux refuses a link
 *  across two bind mounts even when both report the same device, so only a
 *  real link attempt answers this. */
function probeHardlink(fromDir, toDir, fsApi = require("fs")) {
  const name = `.kache-action-link-probe-${process.pid}-${Date.now()}`;
  const src = path.join(fromDir, name);
  const dst = path.join(toDir, name);
  let created = false;
  let madeDir;
  let result = "unknown";
  try {
    fsApi.writeFileSync(src, "", { flag: "wx", mode: 0o600 });
    created = true;
    madeDir = fsApi.mkdirSync(toDir, { recursive: true });
    fsApi.linkSync(src, dst);
    result = "ok";
  } catch (error) {
    if (error && error.code === "EXDEV") result = "cross-mount";
  }
  for (const file of created ? [dst, src] : []) {
    try {
      fsApi.unlinkSync(file);
    } catch {
      // The link may not exist.
    }
  }
  // A directory made only for a probe that failed would be left behind next
  // to the workspace on a persistent runner.
  if (result !== "ok" && madeDir) {
    try {
      fsApi.rmSync(madeDir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }
  return result;
}

/** Keep the cache on the workspace's mount so kache can hardlink artifacts
 *  into target/ (kunobi-ninja/kache#835). A `container:` job bind-mounts
 *  /github/home (HOME) and /__w/_temp (RUNNER_TEMP) separately from /__w,
 *  so neither can link into the workspace; the directory holding the
 *  workspace can. Returns the cache dir to use and at most one message for
 *  the log. */
function colocateCacheDir(
  { cacheDir, configured, workspace, runnerTemp },
  probe = probeHardlink,
) {
  if (!workspace || probe(workspace, cacheDir) !== "cross-mount") {
    return { cacheDir };
  }
  const problem = `${cacheDir} is on a different mount from the workspace ${workspace}, so kache copies every artifact into target/ instead of hardlinking it, which doubles its disk use`;
  if (configured) {
    return {
      cacheDir,
      warning: `cache-dir ${problem}. Set cache-dir to a directory on the workspace's mount.`,
    };
  }
  // RUNNER_TEMP first: the runner empties it after every job. The name next
  // to the workspace cannot be the workspace itself, even for a repo named
  // kache.
  const candidates = [
    runnerTemp && path.join(runnerTemp, "kache"),
    path.join(path.dirname(workspace), ".kache-cache"),
  ].filter(Boolean);
  const colocated = candidates.find((dir) => probe(workspace, dir) === "ok");
  if (colocated) {
    return {
      cacheDir: colocated,
      info: `The default cache dir ${cacheDir} is on a different mount from the workspace ${workspace}. Using ${colocated}, which is on the same mount, so kache can hardlink artifacts.`,
    };
  }
  return {
    cacheDir,
    warning: `The default cache dir ${problem}. Set cache-dir to a directory on the workspace's mount.`,
  };
}

const NODE_CACHE_MIN_FREE_BYTES = 10 * 1024 * 1024 * 1024;

/** Verify that the persistent node store is writable and has enough headroom
 * for a representative Rust build. Operational failures fail open to the
 * ordinary job-local store; trust-policy failures are rejected by setup. */
function checkNodeCacheStore(cacheDir, fsApi = require("fs")) {
  const probe = path.join(
    cacheDir,
    `.kache-action-probe-${process.pid}-${Date.now()}`,
  );
  try {
    fsApi.mkdirSync(cacheDir, { recursive: true });
    fsApi.writeFileSync(probe, "ok", { flag: "wx", mode: 0o600 });
    fsApi.unlinkSync(probe);

    if (typeof fsApi.statfsSync === "function") {
      const stats = fsApi.statfsSync(cacheDir, { bigint: true });
      const free = stats.bavail * stats.bsize;
      if (free < BigInt(NODE_CACHE_MIN_FREE_BYTES)) {
        return {
          ok: false,
          reason: `node cache has only ${free} free bytes (requires ${NODE_CACHE_MIN_FREE_BYTES})`,
        };
      }
    }
    return { ok: true };
  } catch (error) {
    try {
      fsApi.unlinkSync(probe);
    } catch {
      // The probe may not have been created.
    }
    return { ok: false, reason: error.message || String(error) };
  }
}

function nodeCacheFallbackDir() {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) {
    throw new Error("node-cache fallback requires RUNNER_TEMP");
  }
  return path.join(runnerTemp, "kache-fallback");
}

/** Resolve job-owned runtime state separately from a persistent cache store. */
function getRuntimeDir() {
  const input = core.getInput("runtime-dir");
  if (input) return input;
  if (process.env.KACHE_RUNTIME_DIR) return process.env.KACHE_RUNTIME_DIR;

  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) {
    if (isNodeCacheEnabled()) {
      throw new Error(
        "node-cache requires RUNNER_TEMP or an explicit runtime-dir",
      );
    }
    return "";
  }
  return defaultRuntimeDir(process.env, process.platform);
}

/**
 * The runtime directory the action picks when none is configured.
 *
 * The daemon's Unix sockets live in it, and a socket path must fit in
 * `sun_path`: 103 bytes on macOS, 107 on Linux. The old default,
 * `$RUNNER_TEMP/kache-runtime-<run>-<attempt>-<job>`, put the job name inside
 * that budget: on the self-hosted macOS runners it reached exactly 103 bytes for
 * `daemon.sock` with a ten-character job name, so any longer job name, runner
 * name or run id could not bind at all.
 *
 * On Unix the directory is now a fixed-length name under `/tmp`, so the socket
 * path is about 43 bytes whatever the job is called. The name hashes
 * `RUNNER_TEMP` with the job identity: runners that share a host share `/tmp`,
 * and the legs of a matrix share run, attempt and job, so without the runner's
 * own temp directory in the hash, two legs on one host would share a daemon.
 * Windows keeps the old layout, since named pipes are not bound by that limit.
 */
function defaultRuntimeDir(env, platform) {
  const identity = [
    env.GITHUB_RUN_ID || "run",
    env.GITHUB_RUN_ATTEMPT || "1",
    env.GITHUB_JOB || "job",
  ]
    .join("-")
    .replace(/[^A-Za-z0-9_.-]/g, "_");
  if (platform === "win32") {
    return path.join(env.RUNNER_TEMP, `kache-runtime-${identity}`);
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${env.RUNNER_TEMP}\0${identity}`)
    .digest("hex")
    .slice(0, 16);
  return path.posix.join("/tmp", `kache-${digest}`);
}

/**
 * Create a runtime directory in a shared location, or accept one this user
 * already owns.
 *
 * `/tmp` is shared between users and the name is derivable from public run
 * data, so another account could create it first. A directory that is a
 * symlink or belongs to someone else is refused rather than used: the daemon's
 * sockets and locks must not land where another user can reach them.
 */
function ensurePrivateDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`kache runtime directory ${dir} exists and is not a plain directory`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`kache runtime directory ${dir} belongs to another user`);
  }
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** Fail-closed feature probe for Kache releases that understand
 * KACHE_RUNTIME_DIR. `daemon status` resolves configuration without starting
 * the daemon and prints the filesystem socket selector on every platform. */
function daemonStatusUsesRuntimeDir(status, runtimeDir) {
  if (!status || !runtimeDir) return false;
  return status.includes(path.join(runtimeDir, "daemon.sock"));
}

/** v0.15.0 refuses to let a persistent default daemon inherit a remote that
 * exists only in the current job environment, but predates KACHE_RUNTIME_DIR.
 * Older releases retain their legacy behaviour; v0.15.1+ supports isolation. */
function hasUnsafeEnvOnlyDaemonVersion(version) {
  return /^v?0\.15\.0$/.test((version || "").trim());
}

/** The `cache-key-salt` input, or "" when unset. GitHub rejects commas in a
 *  key, so anything outside a small safe set becomes a dash. */
function cacheKeySalt() {
  return core.getInput("cache-key-salt").trim().replace(/[^A-Za-z0-9._-]/g, "-");
}

/** Build a GitHub Actions cache key from Cargo.lock files and kache version.
 *  Including the kache version ensures that binary upgrades (which may change
 *  cache key computation) invalidate stale caches. GH Actions cache is immutable
 *  so without this, old entries would persist forever after a kache update.
 *
 *  `cache-key-salt` is appended to the exact key only. Without it the entry a key
 *  describes is frozen at the first run after a lockfile or kache update, so later
 *  runs cannot publish the artifacts they compiled; a salt such as
 *  `${{ github.sha }}` writes a fresh entry per commit. With a salt, `restoreKeys`
 *  first matches entries with the same Cargo.lock hash, whatever their salt, then
 *  any lockfile. */
async function buildCacheKey(workspace = process.cwd()) {
  const prefix = core.getInput("cache-key-prefix") || "kache";
  const platform = `${os.platform()}-${os.arch()}`;
  const kacheVersion = process.env.KACHE_VERSION || "unknown";
  const salt = cacheKeySalt();

  // Hash all Cargo.lock files in the workspace. @actions/glob expects
  // forward-slash patterns, so normalize Windows backslashes.
  const pattern = `${workspace}/**/Cargo.lock`.replace(/\\/g, "/");
  const globber = await glob.create(pattern, { followSymbolicLinks: false });
  const lockfiles = await globber.glob();

  let lockHash = "no-lockfile";
  if (lockfiles.length > 0) {
    const hasher = crypto.createHash("sha256");
    for (const f of lockfiles.sort()) {
      hasher.update(fs.readFileSync(f));
    }
    lockHash = hasher.digest("hex").slice(0, 16);
  }

  const base = `${prefix}-${kacheVersion}-${platform}-`;
  const lockKey = `${base}${lockHash}`;
  if (!salt) return { key: lockKey, restoreKeys: [base] };
  // No trailing dash, so this also matches the entry saved without a salt.
  return { key: `${lockKey}-${salt}`, restoreKeys: [lockKey, base] };
}

/** The first cc release that wraps C compiles with kache through
 *  RUSTC_WRAPPER, which is how cache-c-cpp works on Linux and macOS. */
const CC_WRAPPER_MIN_VERSION = [1, 2, 66];

/** Whether a `major.minor.patch` version sorts before `minimum`. Anything
 *  after the patch number, such as a pre-release tag, is ignored. */
function versionBefore(version, minimum) {
  const parts = version
    .split(/[.+-]/)
    .slice(0, minimum.length)
    .map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < minimum.length; i++) {
    const part = parts[i] || 0;
    if (part !== minimum[i]) return part < minimum[i];
  }
  return false;
}

/** Versions of the `cc` crate in a Cargo.lock that are too old to route C
 *  compiles through kache. */
function oldCcVersions(lockContent) {
  const versions = [];
  for (const entry of lockContent.split("[[package]]")) {
    const name = /^name = "([^"]+)"/m.exec(entry)?.[1];
    const version = /^version = "([^"]+)"/m.exec(entry)?.[1];
    if (name === "cc" && version && versionBefore(version, CC_WRAPPER_MIN_VERSION)) {
      versions.push(version);
    }
  }
  return versions;
}

/** Every Cargo.lock under `workspace` that pins a cc too old for cache-c-cpp,
 *  found the same way the cache key finds lockfiles. */
async function findOldCcLockfiles(workspace = process.cwd()) {
  const pattern = `${workspace}/**/Cargo.lock`.replace(/\\/g, "/");
  const globber = await glob.create(pattern, { followSymbolicLinks: false });
  const found = [];
  for (const file of (await globber.glob()).sort()) {
    const versions = oldCcVersions(fs.readFileSync(file, "utf8"));
    if (versions.length) found.push({ file, versions });
  }
  return found;
}

/** Where kache keeps incremental sessions to seed later compiles from. */
const SEED_STORE_DIR = "incremental-seeds";

/** The paths the GitHub Actions cache holds: the kache directory's entries,
 *  without the incremental seeds unless `keepSeeds`. Seeds can reach 8 GiB
 *  and help only a runner that builds at the same path. Restore and save must
 *  pass the same list, because @actions/cache derives the entry's version from
 *  it. The entries are listed one by one, since an exclusion only removes a
 *  path the list names. */
function ghCachePaths(cacheDir, keepSeeds) {
  if (keepSeeds) return [cacheDir];
  return [path.join(cacheDir, "*"), `!${path.join(cacheDir, SEED_STORE_DIR)}`];
}

/** Whether the GitHub Actions cache keeps incremental seeds. */
function keepsIncrementalSeeds() {
  return core.getInput("cache-incremental-seeds") === "true";
}

/** Restore kache directory from GitHub Actions cache. Returns cache hit key or undefined. */
async function restoreCache() {
  const cacheDir = getCacheDir();
  const { key, restoreKeys } = await buildCacheKey();
  core.info(`GitHub cache key: ${key}`);
  // A build can change Cargo.lock, so the post step must not compute the salted
  // key again. Unsalted keys are recomputed, which is how those entries refresh.
  if (cacheKeySalt()) core.saveState("gh-cache-key", key);
  try {
    const hitKey = await cache.restoreCache(
      ghCachePaths(cacheDir, keepsIncrementalSeeds()),
      key,
      restoreKeys,
    );
    if (hitKey) {
      core.info(`GitHub cache restored from key: ${hitKey}`);
    } else {
      core.info("GitHub cache miss");
    }
    return hitKey;
  } catch (err) {
    core.warning(`GitHub cache restore failed: ${err.message}`);
    return undefined;
  }
}

/** Whether the post step can skip saving: the restore matched the primary key
 *  exactly, and a GitHub Actions cache entry is immutable, so a save would
 *  compress the whole directory only to be rejected. A restore-key (prefix)
 *  match still saves, under the new key. */
function ghCacheSaveIsRedundant(restoredKey, key) {
  return Boolean(restoredKey) && restoredKey === key;
}

/** Save kache directory to GitHub Actions cache. `restoredKey` is the key the
 *  setup step restored from, if any. `setupKey` is the key it computed, when it
 *  recorded one. */
async function saveCache(restoredKey, setupKey) {
  const cacheDir = getCacheDir();
  if (!fs.existsSync(cacheDir)) {
    core.info("No kache cache directory to save");
    return;
  }
  const key = setupKey || (await buildCacheKey()).key;
  if (ghCacheSaveIsRedundant(restoredKey, key)) {
    core.info(`GitHub cache already holds key ${key}; skipping save`);
    return;
  }
  try {
    const id = await cache.saveCache(ghCachePaths(cacheDir, keepsIncrementalSeeds()), key);
    // @actions/cache logs most failures itself and returns -1 instead of throwing.
    if (id === -1) {
      core.info(`GitHub cache not saved with key: ${key} (reason above)`);
    } else {
      core.info(`GitHub cache saved with key: ${key}`);
    }
  } catch (err) {
    // Cache already exists for this key — not an error
    if (err.message?.includes("already exists")) {
      core.info("GitHub cache already up to date");
    } else {
      core.warning(`GitHub cache save failed: ${err.message}`);
    }
  }
}

/** Get path to kache's event log */
function getEventLogPath() {
  return path.join(getRuntimeDir() || getCacheDir(), "events.jsonl");
}

/** Clear the event log so we only capture this run's events */
function clearEventLog() {
  const logPath = getEventLogPath();
  try {
    fs.writeFileSync(logPath, "");
    core.info("Cleared kache event log");
  } catch {
    // Log may not exist yet — that's fine
  }
}

/** Clear the transfer log so we only capture this run's transfers */
function clearTransferLog() {
  const logPath = path.join(
    getRuntimeDir() || getCacheDir(),
    "transfers.jsonl",
  );
  try {
    fs.writeFileSync(logPath, "");
    core.info("Cleared kache transfer log");
  } catch {
    // Log may not exist yet — that's fine
  }
}

/** Parse events.jsonl and compute stats for this run */
function parseEvents() {
  const logPath = getEventLogPath();
  if (!fs.existsSync(logPath)) return null;
  return parseEventsFrom(fs.readFileSync(logPath, "utf8"));
}

/** Aggregate run stats from raw events.jsonl content. Pure — no fs — so the
 *  hit-rate math, miss sorting and malformed-line handling are unit-testable.
 *  Returns null when there are no parseable events. */
function parseEventsFrom(rawContent) {
  const content = rawContent.trim();
  if (!content) return null;

  const events = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // skip malformed lines
    }
  }

  if (events.length === 0) return null;

  let localHits = 0;
  let remoteHits = 0;
  let misses = 0;
  let errors = 0;
  const missedCrates = [];

  for (const e of events) {
    switch (e.result) {
      case "local_hit":
        localHits++;
        break;
      case "remote_hit":
        remoteHits++;
        break;
      case "miss":
        misses++;
        missedCrates.push({
          name: e.crate_name,
          elapsed_ms: e.elapsed_ms || 0,
          size: e.size || 0,
          cache_key: e.cache_key || "",
        });
        break;
      case "error":
        errors++;
        break;
    }
  }

  const total = localHits + remoteHits + misses;
  const hits = localHits + remoteHits;
  const hitRate = total > 0 ? ((hits / total) * 100).toFixed(1) : "0.0";

  // Sort misses by compile time (most expensive first)
  missedCrates.sort((a, b) => b.elapsed_ms - a.elapsed_ms);

  return {
    total,
    localHits,
    remoteHits,
    hits,
    misses,
    errors,
    hitRate,
    missedCrates,
  };
}

function formatBytes(bytes) {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function formatMs(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Build stats table + cache misses markdown (shared by PR comment and job summary) */
function buildStatsMarkdown(stats, backend, duration) {
  const lines = [];

  // Stats table
  lines.push("| Metric | Value |");
  lines.push("|--------|-------|");
  lines.push(`| Hit rate | ${stats.hitRate}% |`);
  lines.push(`| Local hits | ${stats.localHits} |`);
  lines.push(`| Remote hits | ${stats.remoteHits} |`);
  lines.push(`| Misses | ${stats.misses} |`);
  if (stats.errors > 0) {
    lines.push(`| Errors | ${stats.errors} |`);
  }
  lines.push(`| Total crates | ${stats.total} |`);
  lines.push(`| Backend | ${backend} |`);
  lines.push(`| Duration | ${duration}s |`);

  // Top cache misses
  if (stats.missedCrates.length > 0) {
    const top = stats.missedCrates.slice(0, 10);
    const hasKeys = top.some((c) => c.cache_key);
    lines.push("");
    lines.push("<details>");
    lines.push(`<summary>Cache misses (${stats.misses} crates)</summary>`);
    lines.push("");
    if (hasKeys) {
      lines.push("| Crate | Compile time | Size | Key |");
      lines.push("|-------|-------------|------|-----|");
      for (const c of top) {
        const key = c.cache_key ? `\`${c.cache_key.slice(0, 12)}\` ` : "";
        lines.push(
          `| \`${c.name}\` | ${formatMs(c.elapsed_ms)} | ${formatBytes(c.size)} | ${key}|`,
        );
      }
    } else {
      lines.push("| Crate | Compile time | Size |");
      lines.push("|-------|-------------|------|");
      for (const c of top) {
        lines.push(
          `| \`${c.name}\` | ${formatMs(c.elapsed_ms)} | ${formatBytes(c.size)} |`,
        );
      }
    }
    if (stats.missedCrates.length > 10) {
      const cols = hasKeys ? 4 : 3;
      const empties = "| ".repeat(cols - 1);
      lines.push(`| *... ${stats.missedCrates.length - 10} more* ${empties}|`);
    }
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n");
}

/** Human-readable label identifying this matrix leg: "<job> (<target>)". */
function jobLabel() {
  const job = github.context.job || "build";
  let target;
  try {
    target = getTarget();
  } catch {
    target = "unknown";
  }
  return `${job} (${target})`;
}

/** Per-job sticky-comment marker so parallel matrix jobs don't clobber each
 *  other's comment. Keyed by GITHUB_JOB + target triple. Sanitized to stay on
 *  one line and not break the surrounding HTML comment. */
function commentMarker() {
  const key = jobLabel()
    .replace(/-->/g, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return `<!-- kache-action-comment:${key} -->`;
}

/** Post or update a sticky PR comment with cache stats */
async function postOrUpdateComment(body, token) {
  const context = github.context;

  // Only post on pull requests
  const prNumber =
    context.payload.pull_request?.number || context.issue?.number;
  if (!prNumber) {
    core.info("Not a PR context, skipping comment");
    return;
  }

  const marker = commentMarker();
  const markedBody = `${marker}\n${body}`;
  const octokit = github.getOctokit(token);
  const repo = context.repo;

  // Find existing comment
  const { data: comments } = await octokit.rest.issues.listComments({
    ...repo,
    issue_number: prNumber,
    per_page: 100,
  });

  const existing = comments.find((c) => c.body && c.body.includes(marker));

  if (existing) {
    await octokit.rest.issues.updateComment({
      ...repo,
      comment_id: existing.id,
      body: markedBody,
    });
    core.info(`Updated existing PR comment #${existing.id}`);
  } else {
    await octokit.rest.issues.createComment({
      ...repo,
      issue_number: prNumber,
      body: markedBody,
    });
    core.info("Posted new PR comment");
  }
}

/** Append the per-job label to the first "kache build cache" markdown heading,
 *  so the PR comment is self-identifying regardless of whether the body came
 *  from `kache report` or the legacy JS fallback. No-op if no such heading. */
function labelHeading(markdown, label) {
  // Escape so a future REPORT_HEADING with regex metacharacters stays literal.
  const heading = REPORT_HEADING.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(#{1,6}\\s+${heading})(.*)$`, "im");
  return markdown.replace(re, `$1 — ${label}$2`);
}

/** The action clears Kache's event and transfer logs immediately before the
 * build, so the report rows describe this job even though Kache's generic CLI
 * labels the maximum lookback as "last 24h". Keep the persistent-store section
 * as a snapshot, but make the event window truthful for Actions consumers. */
function labelCurrentJobWindow(markdown) {
  return markdown.replace(
    /^(\|\s*(?:\*\*)?Window(?:\*\*)?\s*\|\s*)last 24h(\s*\|)$/m,
    "$1current job$2",
  );
}

/** Quote a value as a TOML basic string. JSON string escaping emits only
 *  escapes (\" \\ \n \t \uXXXX) that are also valid in TOML basic strings. */
function tomlString(value) {
  return JSON.stringify(String(value));
}

/** Render the action-owned config that carries the S3 remote to the daemon.
 *  Kache v0.15+ deliberately strips KACHE_S3_* from the daemon it spawns
 *  (kunobi-ninja/kache#706): a daemon outlives the build that starts it, so an
 *  inherited remote would depend on which build won the startup race. The
 *  supported channel is the config file the daemon watches — this renders it.
 *  Credentials are deliberately absent: the daemon inherits the masked
 *  credential env vars, and this file must stay safe to persist on shared
 *  runners. */
function renderRemoteConfigToml({ bucket, region, prefix, endpoint, readonly }) {
  const lines = [
    "# Written by kunobi-ninja/kache-action. The kache daemon does not inherit",
    "# KACHE_S3_* from the build environment (kunobi-ninja/kache#706), so the",
    "# remote lives here, in the config file the daemon watches.",
    "# Credentials stay in masked environment variables, never in this file.",
  ];
  if (readonly) {
    lines.push("[cache]", "remote_readonly = true", "");
  }
  lines.push(
    "[cache.remote]",
    'type = "s3"',
    `bucket = ${tomlString(bucket)}`,
    `region = ${tomlString(region)}`,
    `prefix = ${tomlString(prefix)}`,
  );
  if (endpoint) {
    lines.push(`endpoint = ${tomlString(endpoint)}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** Deterministic config location tied to the selected store: the cache-dir
 *  root already holds kache's databases, and a daemon surviving into the next
 *  job (shared runners, node-cache mode) keeps watching the same file. */
function remoteConfigPath(cacheDir) {
  return path.join(cacheDir, "kache-action.toml");
}

/** Atomically materialize the S3 remote where the daemon will read it, and
 *  return the path to export as KACHE_CONFIG. Write-then-rename so a daemon
 *  polling the file never observes a half-written config; an identical
 *  existing file is left untouched so concurrent jobs sharing a store don't
 *  churn the daemon's config watcher. The temp name carries random bytes, not
 *  just a PID — PIDs collide across containers sharing a mounted store. */
function writeRemoteConfig(cacheDir, remote, fsApi = fs) {
  const target = remoteConfigPath(cacheDir);
  const content = renderRemoteConfigToml(remote);
  fsApi.mkdirSync(cacheDir, { recursive: true });
  try {
    if (fsApi.readFileSync(target, "utf8") === content) return target;
  } catch {
    // Missing or unreadable: fall through to the write.
  }
  const tmp = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fsApi.writeFileSync(tmp, content, { mode: 0o600 });
  fsApi.renameSync(tmp, target);
  return target;
}

/** The `Remote:` line kache renders for an S3 remote — `describe()` in
 *  src/config.rs — used to check the daemon picked up OUR remote, not merely
 *  some remote (a stale KACHE_CONFIG could point anywhere). */
function expectedRemoteDescription({ bucket, prefix }) {
  return prefix ? `s3://${bucket}/${prefix}` : `s3://${bucket}`;
}

/** Read the daemon's effective remote from `kache stats` output.
 *  Returns ok: true (the expected remote is active), false (daemon offline,
 *  local-only, misconfigured, or on a different remote), or null (output not
 *  recognized or daemon didn't report its state — older kache; warn only). */
function daemonRemoteFromStats(statsOutput, expectedRemote) {
  const text = statsOutput || "";
  // Older kache prints `Remote:     value`; newer releases print an indented
  // `  Remote   value` row with no colon.
  const row = (label) =>
    new RegExp(`^\\s*${label}(?::\\s*|\\s{2,})(.+)$`, "m").exec(text);
  if (/^offline\b/.test(row("Daemon")?.[1]?.trim() ?? "")) {
    return { ok: false, detail: "daemon offline" };
  }
  const match = row("Remote");
  if (!match) {
    return { ok: null, detail: "no Remote line in `kache stats` output" };
  }
  const detail = match[1].trim();
  if (detail.includes("[client config")) {
    // Older daemon that doesn't report effective config: the line reflects
    // this process, not the daemon, so nothing is proven either way.
    return { ok: null, detail };
  }
  if (
    detail.startsWith("not configured") ||
    detail.startsWith("MISCONFIGURED") ||
    detail.startsWith("local-only")
  ) {
    return { ok: false, detail };
  }
  if (expectedRemote && detail !== expectedRemote) {
    return {
      ok: false,
      detail: `daemon remote is ${detail}, expected ${expectedRemote}`,
    };
  }
  return { ok: true, detail };
}

/** Check if caching is disabled via [no-cache] in the PR description */
function isNoCacheRequested() {
  const context = github.context;
  const body = context.payload.pull_request?.body || "";
  return body.includes("[no-cache]");
}

module.exports = {
  REPORT_HEADING,
  getTarget,
  getTargetFor,
  binaryName,
  assetName,
  verifyChecksum,
  getLatestVersion,
  downloadAndVerify,
  runKache,
  strictMode,
  isS3Configured,
  useGitHubCache,
  isNodeCacheEnabled,
  isForkPullRequest,
  wrapCppCompiler,
  findWindowsClang,
  getCppCompilerEnv,
  getCmakeLauncherEnv,
  hostTargetTriple,
  getCacheDir,
  getCacheDirFor,
  probeHardlink,
  colocateCacheDir,
  checkNodeCacheStore,
  nodeCacheFallbackDir,
  getRuntimeDir,
  defaultRuntimeDir,
  ensurePrivateDir,
  daemonStatusUsesRuntimeDir,
  hasUnsafeEnvOnlyDaemonVersion,
  buildCacheKey,
  oldCcVersions,
  findOldCcLockfiles,
  restoreCache,
  ghCacheSaveIsRedundant,
  ghCachePaths,
  saveCache,
  clearEventLog,
  clearTransferLog,
  parseEvents,
  parseEventsFrom,
  formatBytes,
  formatMs,
  buildStatsMarkdown,
  postOrUpdateComment,
  isNoCacheRequested,
  tomlString,
  renderRemoteConfigToml,
  remoteConfigPath,
  writeRemoteConfig,
  expectedRemoteDescription,
  daemonRemoteFromStats,
  jobLabel,
  commentMarker,
  labelHeading,
  labelCurrentJobWindow,
};
