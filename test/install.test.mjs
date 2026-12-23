// Unit and end-to-end tests for scripts/install-plugin.mjs.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { assertSafeTargetDir, parseArgv, resolveTarget } from "../scripts/install-plugin.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER = path.resolve(TEST_DIR, "..", "scripts", "install-plugin.mjs");

const AGY_STUB = `import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
if (process.env.AGY_STUB_LOG) {
  const entry = { argv };
  if (argv[0] === "plugin" && argv[1] === "install" && argv[2]) {
    entry.hasManifest = fs.existsSync(path.join(argv[2], "plugin.json"));
    entry.hasTestDir = fs.existsSync(path.join(argv[2], "test"));
    entry.hasGitDir = fs.existsSync(path.join(argv[2], ".git"));
  }
  fs.appendFileSync(process.env.AGY_STUB_LOG, JSON.stringify(entry) + "\\n");
}
if (process.env.AGY_STUB_NOT_INSTALLED === "1" && argv[0] === "plugin" && argv[1] === "uninstall") {
  process.stderr.write('Error: error uninstalling plugin: plugin "' + (argv[2] || "pi") + '" is not installed\\n');
  process.exit(1);
}
if (process.env.AGY_STUB_FAIL === "1") {
  process.stderr.write("stub agy failure\\n");
  process.exit(1);
}
process.stdout.write("stub agy ok\\n");
`;

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-install-"));
  const dirs = {
    root,
    workspace: path.join(root, "workspace"),
    config: path.join(root, "antigravity-config"),
    custom: path.join(root, "custom-target"),
    emptyPath: path.join(root, "empty-path"),
    agyStub: path.join(root, "agy-stub.mjs"),
    agyLog: path.join(root, "agy.log"),
  };
  for (const dir of [dirs.workspace, dirs.config, dirs.emptyPath]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(dirs.agyStub, AGY_STUB);

  const run = (args, extraEnv = {}) => {
    const env = { ...process.env };
    delete env.AGY_BIN;
    Object.assign(env, {
      ANTIGRAVITY_CONFIG_DIR: dirs.config,
      AGY_STUB_LOG: dirs.agyLog,
      ...extraEnv,
    });
    return spawnSync(process.execPath, [INSTALLER, ...args], {
      cwd: dirs.workspace,
      encoding: "utf8",
      env,
      windowsHide: true,
    });
  };

  const agyCalls = () => {
    if (!fs.existsSync(dirs.agyLog)) return [];
    return fs
      .readFileSync(dirs.agyLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return {
    ...dirs,
    run,
    agyCalls,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("parseArgv defaults to install and rejects unknown flags / missing values", () => {
  const def = parseArgv([]);
  assert.equal(def.command, "install");
  assert.deepEqual(def.unknown, []);
  assert.deepEqual(def.missingValue, []);

  const explicit = parseArgv(["uninstall", "--workspace", "--json"]);
  assert.equal(explicit.command, "uninstall");
  assert.equal(explicit.flags.workspace, true);
  assert.equal(explicit.flags.json, true);

  const bad = parseArgv(["--bogus", "--dir", "--copy"]);
  assert.deepEqual(bad.unknown, ["--bogus"]);
  assert.deepEqual(bad.missingValue, ["--dir"]);
});

test("resolveTarget enforces mutually exclusive scope options", () => {
  const conflict = resolveTarget({
    flags: { global: true, workspace: true },
    cwd: "/tmp/proj",
    pluginName: "pi",
  });
  assert.match(conflict.error, /mutually exclusive/);
});

test("help, version, unknown flags, and mutually exclusive options exit cleanly", () => {
  const box = sandbox();
  try {
    const help = box.run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /npx github:hhelibeb\/pi-plugin-antigravity/);

    const ver = box.run(["--version"]);
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

    const bad = box.run(["--not-a-flag"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /unknown option: --not-a-flag/);

    const conflict = box.run(["--workspace", "--global"]);
    assert.equal(conflict.status, 2);
    assert.match(conflict.stderr, /mutually exclusive/);
  } finally {
    box.cleanup();
  }
});

test("global install uses agy CLI when available and stages only clean plugin files", () => {
  const box = sandbox();
  try {
    const res = box.run(["--json"], { AGY_BIN: box.agyStub, ANTIGRAVITY_CONFIG_DIR: "" });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.method, "agy");
    assert.equal(out.scope, "global");
    assert.equal(out.plugin, "pi");

    const calls = box.agyCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argv[0], "plugin");
    assert.equal(calls[0].argv[1], "install");
    assert.equal(calls[0].hasManifest, true);
    assert.equal(calls[0].hasTestDir, false);
    assert.equal(calls[0].hasGitDir, false);

    const rm = box.run(["uninstall", "--json"], { AGY_BIN: box.agyStub, ANTIGRAVITY_CONFIG_DIR: "" });
    assert.equal(rm.status, 0, rm.stderr);
    const rmOut = JSON.parse(rm.stdout);
    assert.equal(rmOut.method, "agy");
    assert.equal(rmOut.removed, true);
    assert.deepEqual(box.agyCalls()[1].argv, ["plugin", "uninstall", "pi"]);

    // agy 1.6.2+ exits 1 when uninstalling a plugin that is not installed; treat as idempotent.
    const rmAgain = box.run(["uninstall", "--json"], {
      AGY_BIN: box.agyStub,
      ANTIGRAVITY_CONFIG_DIR: "",
      AGY_STUB_NOT_INSTALLED: "1",
    });
    assert.equal(rmAgain.status, 0, rmAgain.stderr);
    const rmAgainOut = JSON.parse(rmAgain.stdout);
    assert.equal(rmAgainOut.ok, true);
    assert.equal(rmAgainOut.method, "agy");
    assert.equal(rmAgainOut.removed, false);
  } finally {
    box.cleanup();
  }
});

test("ANTIGRAVITY_CONFIG_DIR bypasses agy CLI and installs/uninstalls directly into the custom config dir", () => {
  const box = sandbox();
  try {
    const res = box.run(["--json"], { AGY_BIN: box.agyStub });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.method, "copy");
    assert.equal(out.target, path.join(box.config, "plugins", "pi"));
    assert.equal(box.agyCalls().length, 0, "agy CLI must not run when ANTIGRAVITY_CONFIG_DIR is set");
    assert.equal(fs.existsSync(path.join(box.config, "plugins", "pi", "plugin.json")), true);

    const rm = box.run(["uninstall", "--json"], { AGY_BIN: box.agyStub });
    assert.equal(rm.status, 0, rm.stderr);
    assert.equal(JSON.parse(rm.stdout).method, "copy");
    assert.equal(box.agyCalls().length, 0);
    assert.equal(fs.existsSync(path.join(box.config, "plugins", "pi")), false);
  } finally {
    box.cleanup();
  }
});

test("failing agy CLI reports error and suggests --copy without silently overwriting", () => {
  const box = sandbox();
  try {
    const res = box.run([], { AGY_BIN: box.agyStub, ANTIGRAVITY_CONFIG_DIR: "", AGY_STUB_FAIL: "1" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /agy plugin install.*failed/);
    assert.match(res.stderr, /--copy/);
    assert.equal(fs.existsSync(path.join(box.config, "plugins", "pi")), false);
  } finally {
    box.cleanup();
  }
});

test("global install falls back to copying when agy is not on PATH or --copy is set", () => {
  const box = sandbox();
  try {
    const res = box.run(["--copy", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.method, "copy");
    assert.equal(out.scope, "global");

    const dest = path.join(box.config, "plugins", "pi");
    assert.equal(fs.existsSync(path.join(dest, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(dest, "scripts", "pi-runner.mjs")), true);
    assert.equal(fs.existsSync(path.join(dest, "skills", "pi", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(dest, "agents", "pi-rescue.md")), true);
    assert.equal(fs.existsSync(path.join(dest, "test")), false);
    assert.equal(fs.existsSync(path.join(dest, ".git")), false);

    // Re-installing updates in place cleanly (even with stale files in the old directory).
    fs.writeFileSync(path.join(dest, "stale.txt"), "old");
    const update = box.run(["install", "--copy", "--json"]);
    assert.equal(update.status, 0, update.stderr);
    assert.equal(fs.existsSync(path.join(dest, "stale.txt")), false);
    assert.equal(fs.existsSync(path.join(dest, "plugin.json")), true);

    // Fallback when PATH has no agy binary at all.
    const noAgy = box.run(["--json"], { PATH: box.emptyPath, Path: box.emptyPath });
    assert.equal(noAgy.status, 0, noAgy.stderr);
    assert.equal(JSON.parse(noAgy.stdout).method, "copy");
  } finally {
    box.cleanup();
  }
});

test("workspace install and uninstall operate under .agents/plugins/pi", () => {
  const box = sandbox();
  try {
    const res = box.run(["--workspace", "--json"], { AGY_BIN: box.agyStub });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.method, "copy");
    assert.equal(out.scope, "workspace");
    assert.equal(box.agyCalls().length, 0, "workspace install should not invoke global agy CLI");

    const dest = path.join(box.workspace, ".agents", "plugins", "pi");
    assert.equal(fs.existsSync(path.join(dest, "plugin.json")), true);

    const rm = box.run(["uninstall", "--workspace", "--json"]);
    assert.equal(rm.status, 0, rm.stderr);
    assert.equal(JSON.parse(rm.stdout).removed, true);
    assert.equal(fs.existsSync(dest), false);
  } finally {
    box.cleanup();
  }
});

test("uninstall --dir refuses to delete an unrelated directory without matching plugin.json", () => {
  const box = sandbox();
  try {
    fs.mkdirSync(box.custom, { recursive: true });
    fs.writeFileSync(path.join(box.custom, "important.txt"), "do not delete");

    const res = box.run(["uninstall", "--dir", box.custom]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /refusing to remove/);
    assert.equal(fs.existsSync(path.join(box.custom, "important.txt")), true);
  } finally {
    box.cleanup();
  }
});

test("global install runs an agy .cmd shim located in a path with spaces (Windows)", { skip: process.platform !== "win32" }, () => {
  const box = sandbox();
  try {
    const shimDir = path.join(box.root, "agy bin dir");
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, "agy shim.cmd");
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${box.agyStub}" %*\r\n`);

    const res = box.run(["--json"], { AGY_BIN: shim, ANTIGRAVITY_CONFIG_DIR: "" });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.method, "agy");

    const calls = box.agyCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].argv[0], "plugin");
    assert.equal(calls[0].argv[1], "install");
    assert.equal(calls[0].hasManifest, true);
  } finally {
    box.cleanup();
  }
});

test("assertSafeTargetDir rejects a nonexistent child under a symlinked parent pointing to sourceRoot", () => {
  const box = sandbox();
  try {
    const fakeSource = path.join(box.root, "fake-source");
    fs.mkdirSync(fakeSource, { recursive: true });
    const linkToSource = path.join(box.root, "link-to-source");
    // Use directory junction on Windows (works without admin privileges) and symlink on POSIX.
    fs.symlinkSync(fakeSource, linkToSource, process.platform === "win32" ? "junction" : "dir");

    const nestedNonexistent = path.join(linkToSource, "not-created-yet", "child");
    assert.throws(
      () => assertSafeTargetDir(nestedNonexistent, fakeSource),
      /refusing to operate on source directory/,
    );
  } finally {
    box.cleanup();
  }
});

test("install --copy cleanly replaces a dangling symlink at targetDir", () => {
  const box = sandbox();
  try {
    const danglingTarget = path.join(box.root, "dangling-plugin-link");
    const missingDestination = path.join(box.root, "does-not-exist-target");
    try {
      fs.symlinkSync(missingDestination, danglingTarget, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        return; // Symlink privilege unavailable on this Windows host.
      }
      throw err;
    }

    const res = box.run(["install", "--copy", "--dir", danglingTarget, "--json"]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(danglingTarget, "plugin.json")), true);
    assert.equal(fs.lstatSync(danglingTarget).isDirectory(), true);
  } finally {
    box.cleanup();
  }
});
