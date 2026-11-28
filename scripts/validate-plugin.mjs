#!/usr/bin/env node
// Offline self-check for the plugin manifest, skills, agents, and JS syntax.
// Runs in CI and locally without requiring the `agy` CLI to be installed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function fail(message) {
  errors.push(message);
}

function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return null;
  const fields = {};
  let currentListKey = null;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const listItem = /^\s*-\s+(.+)$/.exec(rawLine);
    if (listItem && currentListKey) {
      fields[currentListKey].push(listItem[1].trim());
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
    if (kv) {
      const [, key, value] = kv;
      if (value.trim() === "") {
        fields[key] = [];
        currentListKey = key;
      } else {
        fields[key] = value.trim();
        currentListKey = null;
      }
    }
  }
  return fields;
}

// 1. Validate package.json & plugin.json
let pkg;
let plugin;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
} catch (err) {
  fail(`package.json is unreadable or invalid JSON: ${err.message}`);
}
try {
  plugin = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
} catch (err) {
  fail(`plugin.json is unreadable or invalid JSON: ${err.message}`);
}

if (pkg && plugin) {
  for (const field of ["name", "displayName", "version", "description", "logo", "license"]) {
    if (typeof plugin[field] !== "string" || !plugin[field].trim()) {
      fail(`plugin.json missing required string field: ${field}`);
    }
  }
  if (pkg.version !== plugin.version) {
    fail(`version mismatch: package.json (${pkg.version}) !== plugin.json (${plugin.version})`);
  }
  if (plugin.logo && !fs.existsSync(path.join(ROOT, plugin.logo))) {
    fail(`plugin.json logo does not exist: ${plugin.logo}`);
  }
  if (!Array.isArray(plugin.suggestedPrompts) || plugin.suggestedPrompts.length === 0) {
    fail("plugin.json should include at least one suggestedPrompts entry");
  }
  if (!Array.isArray(plugin.keywords) || plugin.keywords.length === 0) {
    fail("plugin.json should include keywords");
  }
  if (Array.isArray(pkg.files)) {
    for (const entry of pkg.files) {
      const normalized = entry.replace(/\/+$/, "");
      if (!fs.existsSync(path.join(ROOT, normalized))) {
        fail(`package.json files entry does not exist: ${entry}`);
      }
    }
  }
  if (pkg.bin && typeof pkg.bin === "object") {
    const fileEntries = Array.isArray(pkg.files) ? pkg.files.map((e) => e.replace(/\/+$/, "")) : null;
    for (const [name, rel] of Object.entries(pkg.bin)) {
      const normalizedRel = rel.replace(/^\.\//, "");
      if (!fs.existsSync(path.join(ROOT, normalizedRel))) {
        fail(`package.json bin.${name} target does not exist: ${rel}`);
      }
      if (
        fileEntries &&
        !fileEntries.some((entry) => normalizedRel === entry || normalizedRel.startsWith(`${entry}/`))
      ) {
        fail(`package.json bin.${name} target is not included in package.json files: ${rel}`);
      }
    }
  }
}

// 2. Validate skills/*/SKILL.md
const skillsDir = path.join(ROOT, "skills");
if (!fs.existsSync(skillsDir)) {
  fail("skills/ directory is missing");
} else {
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (entries.length === 0) fail("skills/ contains no skill directories");
  for (const dir of entries) {
    const skillFile = path.join(skillsDir, dir.name, "SKILL.md");
    if (!fs.existsSync(skillFile)) {
      fail(`skills/${dir.name}/SKILL.md is missing`);
      continue;
    }
    const fm = parseFrontmatter(fs.readFileSync(skillFile, "utf8"));
    if (!fm) {
      fail(`skills/${dir.name}/SKILL.md is missing YAML frontmatter`);
      continue;
    }
    if (fm.name !== dir.name) {
      fail(`skills/${dir.name}/SKILL.md frontmatter name (${fm.name}) does not match directory (${dir.name})`);
    }
    if (typeof fm.description !== "string" || fm.description.length < 10) {
      fail(`skills/${dir.name}/SKILL.md needs a descriptive frontmatter description`);
    }
  }
}

// 3. Validate agents/*.md
const agentsDir = path.join(ROOT, "agents");
if (fs.existsSync(agentsDir)) {
  for (const file of fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"))) {
    const content = fs.readFileSync(path.join(agentsDir, file), "utf8");
    const fm = parseFrontmatter(content);
    if (!fm) {
      fail(`agents/${file} is missing YAML frontmatter`);
      continue;
    }
    if (typeof fm.name !== "string" || !fm.name) {
      fail(`agents/${file} frontmatter missing name`);
    }
    if (typeof fm.description !== "string" || fm.description.length < 10) {
      fail(`agents/${file} frontmatter missing description`);
    }
    if (Array.isArray(fm.skills)) {
      for (const ref of fm.skills) {
        const target = path.join(ROOT, ref, "SKILL.md");
        if (!fs.existsSync(target)) {
          fail(`agents/${file} references missing skill: ${ref}`);
        }
      }
    }
  }
}

// 4. Syntax-check all .mjs files under scripts/ and test/
function walkMjs(dir, list = []) {
  if (!fs.existsSync(dir)) return list;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMjs(full, list);
    else if (entry.isFile() && entry.name.endsWith(".mjs")) list.push(full);
  }
  return list;
}

const mjsFiles = [...walkMjs(path.join(ROOT, "scripts")), ...walkMjs(path.join(ROOT, "test"))];
for (const file of mjsFiles) {
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8", windowsHide: true });
  if (check.status !== 0) {
    fail(`syntax error in ${path.relative(ROOT, file)}: ${(check.stderr || "").trim()}`);
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    process.stderr.write(`[validate-plugin] ERROR: ${err}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `[validate-plugin] OK — manifest, skills, agents, and ${mjsFiles.length} JS modules verified.\n`,
);
