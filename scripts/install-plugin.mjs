#!/usr/bin/env node
// install-plugin.mjs — standalone installer/uninstaller for the Antigravity Pi plugin.
//
// Kept separate from scripts/pi-runner.mjs and scripts/lib/* so the runner
// stays completely host-agnostic while users can install or update the plugin
// directly via `npx github:hhelibeb/pi-plugin-antigravity`.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildCmdShimCommandLine } from "./lib/proc.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SELF), "..");

const PLUGIN_ENTRIES = [
  "plugin.json",
  "package.json",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
  "CHANGELOG.md",
  "assets",
  "agents",
  "skills",
  "scripts",
];

const VALUE_FLAGS = new Set(["dir", "cwd"]);
const BOOLEAN_FLAGS = new Set(["global", "workspace", "copy", "json", "help", "version"]);

/** Read manifest metadata from plugin.json / package.json. */
export function readManifest(rootDir = ROOT_DIR) {
  const pluginPath = path.join(rootDir, "plugin.json");
  const pkgPath = path.join(rootDir, "package.json");
  const plugin = JSON.parse(fs.readFileSync(pluginPath, "utf8"));
  let pkgVersion = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkgVersion = typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    /* package.json is optional for manifest lookup */
  }
  const name = typeof plugin.name === "string" && plugin.name.trim() ? plugin.name.trim() : "pi";
  const version = (typeof plugin.version === "string" && plugin.version.trim()) || pkgVersion || "0.0.0";
  return { name, version, displayName: plugin.displayName || name };
}

/**
 * Parse installer CLI argv strictly.
 * Defaults to `install` when no subcommand is given.
 * @param {string[]} argv
 */
export function parseArgv(argv) {
  const flags = {};
  const rest = [];
  const unknown = [];
  const missingValue = [];
  let command = "install";
  let index = 0;

  if (argv[0] && !argv[0].startsWith("-")) {
    command = argv[0];
    index = 1;
  }

  for (; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      rest.push(...argv.slice(index + 1));
      break;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "-V") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (/^-[A-Za-z]/.test(token)) {
        unknown.push(token);
      } else {
        rest.push(token);
      }
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inlineValue = eq === -1 ? null : token.slice(eq + 1);

    if (VALUE_FLAGS.has(name)) {
      if (inlineValue !== null) {
        if (!inlineValue.trim()) {
          missingValue.push(`--${name}`);
        } else {
          flags[name] = inlineValue;
        }
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || next === "--" || next.startsWith("--") || /^-[A-Za-z]/.test(next)) {
        missingValue.push(`--${name}`);
        continue;
      }
      flags[name] = next;
      index += 1;
      continue;
    }

    if (BOOLEAN_FLAGS.has(name) && inlineValue === null) {
      flags[name] = true;
      continue;
    }

    unknown.push(token);
  }

  return { command, flags, rest, unknown, missingValue };
}

function flagString(flags, name) {
  const value = flags[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function flagBool(flags, name) {
  return flags[name] === true;
}

function warn(message) {
  process.stderr.write(`[pi-plugin-antigravity] ${message}\n`);
}

/** Resolve global Antigravity config root (~/.gemini/config unless overridden). */
export function configRoot(env = process.env) {
  const override = (env.ANTIGRAVITY_CONFIG_DIR || "").trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".gemini", "config");
}

function hasCustomConfigDir(env = process.env) {
  return Boolean((env.ANTIGRAVITY_CONFIG_DIR || "").trim());
}

/** Resolve install scope and destination directory. */
export function resolveTarget({ flags, cwd, pluginName, env = process.env }) {
  const wantGlobal = flagBool(flags, "global");
  const wantWorkspace = flagBool(flags, "workspace");
  const customDir = flagString(flags, "dir");

  const chosen = [wantGlobal, wantWorkspace, Boolean(customDir)].filter(Boolean).length;
  if (chosen > 1) {
    return { error: "options --global, --workspace, and --dir are mutually exclusive" };
  }

  if (customDir) {
    return { scope: "custom", targetDir: path.resolve(cwd, customDir) };
  }
  if (wantWorkspace) {
    return { scope: "workspace", targetDir: path.join(cwd, ".agents", "plugins", pluginName) };
  }
  return { scope: "global", targetDir: path.join(configRoot(env), "plugins", pluginName) };
}

function canonicalPath(p) {
  let current = path.resolve(p);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(p);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function normalizeForCompare(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isSameOrInside(candidate, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathExistsNoFollow(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Refuse dangerous destinations (filesystem root, home directory, or package source). */
export function assertSafeTargetDir(targetDir, sourceRoot = ROOT_DIR) {
  const resolved = path.resolve(targetDir);
  const dstCanon = canonicalPath(resolved);
  if (path.parse(resolved).root === resolved || path.parse(dstCanon).root === dstCanon) {
    throw new Error(`refusing to operate on filesystem root: ${resolved}`);
  }
  const home = path.resolve(os.homedir());
  if (normalizeForCompare(dstCanon) === normalizeForCompare(canonicalPath(home))) {
    throw new Error(`refusing to operate on home directory: ${resolved}`);
  }
  const srcCanon = canonicalPath(sourceRoot);
  if (isSameOrInside(dstCanon, srcCanon) || isSameOrInside(srcCanon, dstCanon)) {
    throw new Error(`refusing to operate on source directory or its ancestor/child: ${resolved}`);
  }
}

function findExecutableOnPath(names, env = process.env) {
  const pathEnv = env.PATH || env.Path || "";
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (process.platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        /* try next candidate */
      }
    }
  }
  return null;
}

/**
 * Locate the `agy` CLI if installed.
 * Supports `AGY_BIN` override (including `.mjs`/`.js` scripts for testing).
 */
export function resolveAgy(env = process.env) {
  const envBin = (env.AGY_BIN || "").trim();
  if (envBin) {
    if (!fs.existsSync(envBin)) {
      return { missing: true, bin: envBin, via: "AGY_BIN" };
    }
    if (/\.(?:mjs|cjs|js)$/i.test(envBin)) {
      return { cmd: process.execPath, prefix: [envBin], bin: envBin, via: "AGY_BIN" };
    }
    if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(envBin)) {
      return { cmd: envBin, prefix: [], bin: envBin, via: "AGY_BIN", cmdShim: true };
    }
    return { cmd: envBin, prefix: [], bin: envBin, via: "AGY_BIN" };
  }

  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
  const found = findExecutableOnPath(names, env);
  if (!found) return null;

  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(found)) {
    return { cmd: found, prefix: [], bin: found, via: "PATH", cmdShim: true };
  }
  return { cmd: found, prefix: [], bin: found, via: "PATH" };
}

function runAgy(resolved, args) {
  if (resolved.cmdShim) {
    const quoted = buildCmdShimCommandLine(resolved.cmd, [...resolved.prefix, ...args]);
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${quoted}"`], {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(resolved.cmd, [...resolved.prefix, ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
}

/** Copy only clean plugin files (excluding tests, .git, .github, etc.) into destDir. */
export function copyPluginPayload(sourceRoot, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of PLUGIN_ENTRIES) {
    const src = path.join(sourceRoot, entry);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(destDir, entry);
    fs.cpSync(src, dst, { recursive: true, dereference: false });
  }
}

/** Atomically stage and replace targetDir with the clean plugin bundle. */
function installByCopy(sourceRoot, targetDir) {
  assertSafeTargetDir(targetDir, sourceRoot);
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });

  const stage = fs.mkdtempSync(path.join(parent, ".pi-plugin-stage-"));
  const backup = path.join(parent, `.pi-plugin-backup-${process.pid}-${Date.now()}`);
  let movedExisting = false;

  try {
    copyPluginPayload(sourceRoot, stage);
    if (!fs.existsSync(path.join(stage, "plugin.json"))) {
      throw new Error("staged bundle is missing plugin.json");
    }

    if (pathExistsNoFollow(targetDir)) {
      fs.renameSync(targetDir, backup);
      movedExisting = true;
    }

    fs.renameSync(stage, targetDir);

    if (movedExisting) {
      fs.rmSync(backup, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedExisting && !pathExistsNoFollow(targetDir) && pathExistsNoFollow(backup)) {
      try {
        fs.renameSync(backup, targetDir);
      } catch {
        /* best-effort rollback */
      }
    }
    throw err;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function cmdInstall(flags, cwd, env = process.env) {
  const manifest = readManifest(ROOT_DIR);
  const resolvedTarget = resolveTarget({ flags, cwd, pluginName: manifest.name, env });
  if (resolvedTarget.error) {
    warn(resolvedTarget.error);
    return 2;
  }

  const { scope, targetDir } = resolvedTarget;
  const forceCopy = flagBool(flags, "copy") || hasCustomConfigDir(env);
  const asJson = flagBool(flags, "json");

  if (scope === "global" && !forceCopy) {
    const agy = resolveAgy(env);
    if (agy?.missing) {
      warn(`AGY_BIN does not exist: ${agy.bin}`);
      return 1;
    }
    if (agy) {
      const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-plugin-stage-"));
      const stageDir = path.join(stageRoot, manifest.name);
      try {
        copyPluginPayload(ROOT_DIR, stageDir);
        const res = runAgy(agy, ["plugin", "install", stageDir]);
        if (res.status !== 0) {
          const detail = (res.stderr || res.stdout || "").trim() || `exit code ${res.status}`;
          warn(`\`agy plugin install\` failed (${detail}). Re-run with --copy to install directly to ${targetDir}.`);
          return 1;
        }
        const payload = {
          ok: true,
          action: "install",
          method: "agy",
          scope,
          plugin: manifest.name,
          version: manifest.version,
          target: targetDir,
          agyBin: agy.bin,
        };
        if (asJson) {
          process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Installed ${manifest.displayName} (${manifest.name} v${manifest.version}) via \`agy plugin install\`.\n` +
              "Run `agy plugin list` or `/pi-setup` in Antigravity to verify.\n",
          );
        }
        return 0;
      } finally {
        fs.rmSync(stageRoot, { recursive: true, force: true });
      }
    }
  }

  try {
    installByCopy(ROOT_DIR, targetDir);
  } catch (err) {
    warn(`failed to install plugin to ${targetDir}: ${err.message}`);
    return 1;
  }

  const payload = {
    ok: true,
    action: "install",
    method: "copy",
    scope,
    plugin: manifest.name,
    version: manifest.version,
    target: targetDir,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Installed ${manifest.displayName} (${manifest.name} v${manifest.version}) to ${targetDir}\n` +
        "Restart Antigravity (or run `/pi-setup`) to verify the plugin is discovered.\n",
    );
  }
  return 0;
}

function cmdUninstall(flags, cwd, env = process.env) {
  const manifest = readManifest(ROOT_DIR);
  const resolvedTarget = resolveTarget({ flags, cwd, pluginName: manifest.name, env });
  if (resolvedTarget.error) {
    warn(resolvedTarget.error);
    return 2;
  }

  const { scope, targetDir } = resolvedTarget;
  const forceCopy = flagBool(flags, "copy") || hasCustomConfigDir(env);
  const asJson = flagBool(flags, "json");

  if (scope === "global" && !forceCopy) {
    const agy = resolveAgy(env);
    if (agy?.missing) {
      warn(`AGY_BIN does not exist: ${agy.bin}`);
      return 1;
    }
    if (agy) {
      const res = runAgy(agy, ["plugin", "uninstall", manifest.name]);
      if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || "").trim() || `exit code ${res.status}`;
        if (/\bnot installed\b/i.test(detail)) {
          const payload = {
            ok: true,
            action: "uninstall",
            method: "agy",
            scope,
            plugin: manifest.name,
            target: targetDir,
            removed: false,
          };
          if (asJson) {
            process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
          } else {
            process.stdout.write(`Plugin ${manifest.name} is not installed.\n`);
          }
          return 0;
        }
        warn(`\`agy plugin uninstall ${manifest.name}\` failed (${detail}). Re-run with --copy to remove ${targetDir} directly.`);
        return 1;
      }
      const payload = {
        ok: true,
        action: "uninstall",
        method: "agy",
        scope,
        plugin: manifest.name,
        target: targetDir,
        removed: true,
      };
      if (asJson) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        process.stdout.write(`Uninstalled ${manifest.name} via \`agy plugin uninstall\`.\n`);
      }
      return 0;
    }
  }

  try {
    assertSafeTargetDir(targetDir, ROOT_DIR);
  } catch (err) {
    warn(err.message);
    return 1;
  }

  if (!fs.existsSync(targetDir)) {
    const payload = {
      ok: true,
      action: "uninstall",
      method: "copy",
      scope,
      plugin: manifest.name,
      target: targetDir,
      removed: false,
    };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`Plugin is not installed at ${targetDir}.\n`);
    }
    return 0;
  }

  // Fail closed: only remove directories that clearly contain this plugin manifest.
  const manifestFile = path.join(targetDir, "plugin.json");
  let targetManifest = null;
  try {
    targetManifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  } catch {
    /* handled below */
  }
  if (!targetManifest || targetManifest.name !== manifest.name) {
    warn(
      `refusing to remove ${targetDir}: missing plugin.json with name "${manifest.name}"`,
    );
    return 1;
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  const payload = {
    ok: true,
    action: "uninstall",
    method: "copy",
    scope,
    plugin: manifest.name,
    target: targetDir,
    removed: true,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`Removed ${manifest.name} plugin from ${targetDir}\n`);
  }
  return 0;
}

function printHelp() {
  const manifest = readManifest(ROOT_DIR);
  process.stdout.write(
    `pi-plugin-antigravity v${manifest.version} — install or update the Pi plugin for Google Antigravity

Usage:
  npx github:hhelibeb/pi-plugin-antigravity [command] [options]
  pi-plugin-antigravity [command] [options]

Commands:
  install            Install or update the plugin (default when omitted)
  uninstall          Remove the installed plugin
  help               Show this help text
  version            Print plugin version

Options:
  --global           Install/uninstall globally (default; uses \`agy plugin\` when available, else ~/.gemini/config/plugins/${manifest.name})
  --workspace        Install/uninstall in the current workspace (.agents/plugins/${manifest.name})
  --dir <path>       Install/uninstall at a custom directory
  --cwd <dir>        Working directory for --workspace or relative --dir (default: current directory)
  --copy             Skip \`agy plugin\` CLI and copy/remove files directly in the global plugins directory
  --json             Machine-readable JSON output
  -h, --help         Show this help text
  -v, --version      Print version

Environment:
  AGY_BIN                Explicit path to the \`agy\` CLI binary
  ANTIGRAVITY_CONFIG_DIR Override global Antigravity config dir (uses direct copy; default: ~/.gemini/config)

Examples:
  npx github:hhelibeb/pi-plugin-antigravity
  npx github:hhelibeb/pi-plugin-antigravity#v${manifest.version}
  npx github:hhelibeb/pi-plugin-antigravity --workspace
  npx github:hhelibeb/pi-plugin-antigravity uninstall
`,
  );
}

export async function main(argv, env = process.env) {
  const { command, flags, rest, unknown, missingValue } = parseArgv(argv);

  if (flagBool(flags, "version") || command === "version") {
    process.stdout.write(`${readManifest(ROOT_DIR).version}\n`);
    return 0;
  }

  if (flagBool(flags, "help") || command === "help") {
    printHelp();
    return 0;
  }

  if (unknown.length) {
    warn(`unknown option${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
    process.stdout.write("Run with `--help` to see supported options.\n");
    return 2;
  }

  if (missingValue.length) {
    warn(`missing value for option${missingValue.length === 1 ? "" : "s"}: ${missingValue.join(", ")}`);
    process.stdout.write("Run with `--help` to see supported options.\n");
    return 2;
  }

  if (rest.length) {
    warn(`unexpected argument${rest.length === 1 ? "" : "s"}: ${rest.join(" ")}`);
    process.stdout.write("Run with `--help` to see supported options.\n");
    return 2;
  }

  const cwd = path.resolve(flagString(flags, "cwd") || process.cwd());

  switch (command) {
    case "install":
      return cmdInstall(flags, cwd, env);
    case "uninstall":
      return cmdUninstall(flags, cwd, env);
    default:
      warn(`unknown command: ${command}`);
      printHelp();
      return 1;
  }
}

function sameRealPath(a, b) {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

const invokedDirectly = Boolean(process.argv[1]) && sameRealPath(process.argv[1], SELF);

if (invokedDirectly) {
  const exitCode = await main(process.argv.slice(2));
  process.exitCode = exitCode;
}
