// @ai-generated - Claude Fable 5.2 (Anthropic)
/**
 * Builds and gates the Anthropic directory edition of this plugin.
 *
 * The repository root is the generic source: it holds build tooling, tests,
 * CI and audit output next to the plugin. The Anthropic plugin directory
 * takes only Markdown, text, JSON, YAML and image files from a publisher
 * that is not a Verified organization, so the root cannot be submitted.
 * This script copies the plugin's own files into dist/directory/ and then
 * checks that folder against the directory's file rules.
 *
 * What is copied and how the README is trimmed is set in
 * source/directory.json, so this file can be reused unchanged in a sister
 * repository.
 *
 * Usage (from tooling/):
 *   tsx build-directory.ts                      build dist/directory and gate it
 *   tsx build-directory.ts --out <dir>          build somewhere else
 *   tsx build-directory.ts --check-only <dir>   gate an existing folder, write nothing
 *   tsx build-directory.ts --expect-version X   also fail unless the manifest version is X
 *
 * Exit code 1 means the gate found something. Node built-ins only.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, extname, join, posix, relative, resolve, sep } from "path";
import { fileURLToPath } from "url";
import { TextDecoder } from "util";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

// ============================================================================
// RULES (edit here when the directory changes what it accepts)
// ============================================================================

const TEXT_EXT = [".md", ".txt", ".json", ".yml", ".yaml"];
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
// Files that may keep a name with no accepted extension.
const ALLOWED_NAMES = ["LICENSE"];
const FORBIDDEN_NAMES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "bun.lock",
  "tsconfig.json",
  "marketplace.json",
  ".mcp.json",
  ".npmrc",
  ".gitattributes",
  ".gitmodules",
  "claude.md",
  "agents.md",
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
];
const FORBIDDEN_DIRS = ["hooks", "scripts", "node_modules", ".github", ".git", "__macosx", "tooling"];
const MAX_FILES = 512;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_ANY_BYTES = 5 * 1024 * 1024;
const MIN_README_WORDS = 40;
const FORBIDDEN_MANIFEST_KEYS = ["hooks", "mcpServers", "lspServers"];
// The directory accepts only these pre-approved tools from a publisher that
// is not a Verified organization. Anything else refuses the version.
const DIRECTORY_TOOLS = ["Read", "Grep", "Glob", "LS"];
const TOOLS_LINE = /^(allowed-tools|allowedTools):[ \t]*(.*)$/m;

function parseToolList(value: string): string[] | null {
  const v = value.trim();
  if (v === "") return null; // a block list on the next lines, not supported here
  const inner = v.startsWith("[") && v.endsWith("]") ? v.slice(1, -1) : v;
  return inner.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

/** Cuts a command or skill's pre-approved tool list down to what the directory accepts. */
function limitAllowedTools(file: string, text: string): string {
  const front = /^---\n([\s\S]*?)\n---(\n|$)/.exec(text);
  if (!front) return text;
  const line = TOOLS_LINE.exec(front[1]);
  if (!line) return text;
  const tools = parseToolList(line[2]);
  if (tools === null) fail(file + ": allowed-tools must be an inline list, for example [Read, Grep]");
  const kept = tools.filter((tool) => DIRECTORY_TOOLS.includes(tool));
  const replacement = kept.length > 0 ? line[1] + ": [" + kept.join(", ") + "]" : null;
  const newFront = replacement === null
    ? front[1].split("\n").filter((l) => !TOOLS_LINE.test(l)).join("\n")
    : front[1].replace(TOOLS_LINE, () => replacement);
  return "---\n" + newFront + "\n---" + front[2] + text.slice(front[0].length);
}

const TEXT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "package launcher", re: /\b(npx|bunx|pnpm\s+dlx|yarn\s+dlx|uvx|pipx\s+run|uv\s+run)\b/ },
  {
    label: "package install command",
    re: /\b(npm\s+(install|ci|i)\b|pip3?\s+install|uv\s+pip\s+install|yarn\s+(install|add)\b|pnpm\s+(install|add)\b|bun\s+(install|add)\b)/,
  },
  { label: "download-and-run command", re: /\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n|]*\|\s*(sh|bash|zsh|iex|python3?|node)\b/ },
  { label: "credential environment variable", re: /\$\{?(?:env:)?[A-Z][A-Z0-9_]*(?:TOKEN|API_KEY|SECRET|PASSWORD)\b/ },
];

// ============================================================================
// TYPES
// ============================================================================

interface DirectoryConfig {
  include: string[];
  manifest: { from: string; dropKeys: string[] };
  readme: {
    from: string;
    dropSections: string[];
    dropLinePatterns: string[];
    append: string[];
  };
}

interface Options {
  out: string;
  checkOnly: string | null;
  expectVersion: string | null;
  config: string;
}

// ============================================================================
// HELPERS
// ============================================================================

function fail(message: string): never {
  console.error("build-directory: " + message);
  process.exit(1);
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function walk(dir: string, base: string = dir): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walk(full, base));
    } else {
      found.push(toPosix(relative(base, full)));
    }
  }
  return found.sort();
}

function readJson(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (err) {
    return fail("cannot read JSON " + path + ": " + (err as Error).message);
  }
}

function decodeUtf8(buf: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function stripCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ");
}

function looksLikeImage(ext: string, buf: Buffer): boolean {
  if (ext === ".png") return buf.length > 8 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  if (ext === ".jpg" || ext === ".jpeg") return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (ext === ".gif") return buf.subarray(0, 4).toString("latin1") === "GIF8";
  if (ext === ".webp") return buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
}

// ============================================================================
// BUILD
// ============================================================================

/**
 * Drops whole sections (by heading text) and single lines (by pattern) from
 * the root README. A heading named in the config that is not found stops the
 * build: the README changed shape and the config has to follow it.
 */
function buildReadme(config: DirectoryConfig): string {
  const source = readFileSync(join(ROOT, config.readme.from), "utf8").replace(/\r\n/g, "\n");
  const linePatterns = config.readme.dropLinePatterns.map((p) => new RegExp(p));
  const wanted = new Set(config.readme.dropSections);
  const seen = new Set<string>();
  const kept: string[] = [];
  let inFence = false;
  let skipLevel = 0;

  for (const line of source.split("\n")) {
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    const heading = inFence ? null : /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2];
      if (skipLevel > 0 && level <= skipLevel) skipLevel = 0;
      if (skipLevel === 0 && wanted.has(title)) {
        seen.add(title);
        skipLevel = level;
      }
    }
    if (skipLevel > 0) continue;
    if (linePatterns.some((re) => re.test(line))) continue;
    kept.push(line);
  }

  for (const title of wanted) {
    if (!seen.has(title)) fail("README section not found: " + title + " (update source/directory.json)");
  }

  const body = kept.concat([""], config.readme.append).join("\n");
  return body.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// Directory-only versions of commands live in source/directory/. A file there
// replaces the body of the same-named plugin file in the directory edition.
// Its first line declares which sections differ from the generic source:
//   <!-- differs: Heading one; Heading two -->
// Every other section must equal the source, so the two cannot drift apart.
const OVERRIDE_DIR = join(ROOT, "source", "directory");

function splitSections(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of body.split(/^(?=## )/m)) {
    const heading = /^## (.*)\n/.exec(part);
    out.set(heading ? heading[1].trim() : "(intro)", part.trimEnd());
  }
  return out;
}

function applyDirectoryOverride(file: string, text: string): string {
  const overridePath = join(OVERRIDE_DIR, file);
  if (!existsSync(overridePath)) return text;
  const override = readFileSync(overridePath, "utf8").replace(/\r\n/g, "\n");
  const declared = /^<!-- differs: (.*) -->\n/.exec(override);
  if (!declared) fail("source/directory/" + file + " must start with a '<!-- differs: ... -->' line");
  const allowed = declared[1].split(";").map((s) => s.trim()).filter(Boolean);
  const body = override.slice(declared[0].length);
  const front = /^---\n[\s\S]*?\n---\n/.exec(text);
  if (!front) fail(file + " has no front matter to keep");
  const source = splitSections(text.slice(front[0].length));
  const edition = splitSections(body);
  for (const [heading, section] of edition) {
    if (allowed.includes(heading)) continue;
    if (!source.has(heading)) fail("source/directory/" + file + ": section '" + heading + "' is not in the source and is not declared");
    if (source.get(heading) !== section) fail("source/directory/" + file + ": section '" + heading + "' differs from the source but is not declared. Update it, or add it to the differs line.");
  }
  for (const heading of source.keys()) {
    if (!edition.has(heading) && !allowed.includes(heading)) fail("source/directory/" + file + ": source section '" + heading + "' is missing and is not declared");
  }
  for (const heading of allowed) {
    if (!edition.has(heading) && !source.has(heading)) fail("source/directory/" + file + ": declared section '" + heading + "' exists in neither file");
  }
  return front[0] + body;
}
function copyInto(out: string, rel: string): void {
  const from = join(ROOT, rel);
  if (!existsSync(from)) fail("include path not found: " + rel);
  const files = statSync(from).isDirectory() ? walk(from).map((f) => posix.join(toPosix(rel), f)) : [toPosix(rel)];
  for (const file of files) {
    const target = join(out, file);
    mkdirSync(dirname(target), { recursive: true });
    const ext = extname(file).toLowerCase();
    if (TEXT_EXT.includes(ext)) {
      // One line-ending style, so the output is the same on every machine.
      const raw = readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
      const text = ext === ".md" ? applyDirectoryOverride(file, raw) : raw;
      writeFileSync(target, ext === ".md" ? limitAllowedTools(file, text) : text);
    } else {
      copyFileSync(join(ROOT, file), target);
    }
  }
}

function build(config: DirectoryConfig, out: string): void {
  const resolvedOut = resolve(out);
  if (resolvedOut === ROOT || ROOT.startsWith(resolvedOut + sep)) fail("refusing to build into " + resolvedOut);
  rmSync(resolvedOut, { recursive: true, force: true });
  mkdirSync(resolvedOut, { recursive: true });

  for (const rel of config.include) copyInto(resolvedOut, rel);

  const manifest = readJson(join(ROOT, config.manifest.from));
  for (const key of config.manifest.dropKeys) delete manifest[key];
  const manifestOut = join(resolvedOut, ".claude-plugin", "plugin.json");
  mkdirSync(dirname(manifestOut), { recursive: true });
  writeFileSync(manifestOut, JSON.stringify(manifest, null, 2) + "\n");

  writeFileSync(join(resolvedOut, "README.md"), buildReadme(config));

  // Text the directory edition must not carry, set per repository in
  // source/directory.json ("forbiddenText", a list of regular expressions).
  const forbidden = ((config as unknown as { forbiddenText?: string[] }).forbiddenText ?? []).map((p) => new RegExp(p));
  for (const rel of walk(resolvedOut)) {
    if (!TEXT_EXT.includes(extname(rel).toLowerCase())) continue;
    const content = readFileSync(join(resolvedOut, rel), "utf8");
    for (const pattern of forbidden) {
      const hit = pattern.exec(content);
      if (hit) fail(rel + " contains text the directory edition must not carry: " + JSON.stringify(hit[0]) + " (" + pattern.source + ")");
    }
  }
  // The version has one owner per file; they must agree before a release.
  const versions: Record<string, unknown> = { [config.manifest.from]: manifest.version };
  const pkg = join(HERE, "package.json");
  if (existsSync(pkg)) versions["tooling/package.json"] = readJson(pkg).version;
  const src = join(ROOT, "source", "manifest.json");
  if (existsSync(src)) {
    const sourceManifest = readJson(src);
    const metadata = sourceManifest.metadata as { version?: unknown } | undefined;
    versions["source/manifest.json"] = metadata?.version ?? sourceManifest.version;
  }
  for (const [file, version] of Object.entries(versions)) {
    if (typeof version !== "string") fail("no version found in " + file);
  }
  const distinct = new Set(Object.values(versions).map((v) => String(v)));
  if (distinct.size > 1) fail("version mismatch: " + JSON.stringify(versions));
}

// ============================================================================
// GATE
// ============================================================================

function gate(dir: string, expectVersion: string | null): string[] {
  const findings: string[] = [];
  const add = (file: string, message: string): void => {
    findings.push(file + ": " + message);
  };
  if (!existsSync(dir)) return [dir + ": folder not found"];

  const files = walk(dir);
  if (files.length > MAX_FILES) add(".", files.length + " files, the limit is " + MAX_FILES);

  const lowerSeen = new Map<string, string>();
  for (const file of files) {
    const parts = file.split("/");
    const name = parts[parts.length - 1];
    const ext = extname(name).toLowerCase();
    const buf = readFileSync(join(dir, file));

    const clash = lowerSeen.get(file.toLowerCase());
    if (clash) add(file, "differs from " + clash + " only by capitalization");
    lowerSeen.set(file.toLowerCase(), file);

    for (const part of parts.slice(0, -1)) {
      if (FORBIDDEN_DIRS.includes(part.toLowerCase())) add(file, "inside a folder the directory edition must not ship: " + part);
    }
    if (FORBIDDEN_NAMES.includes(name.toLowerCase())) add(file, "file name is not accepted");
    if (/[:<>"|?*]/.test(name) || /[. ]$/.test(name)) add(file, "file name is not valid on Windows");

    const isText = TEXT_EXT.includes(ext) || ALLOWED_NAMES.includes(name);
    const isImage = IMAGE_EXT.includes(ext);
    if (!isText && !isImage) {
      add(file, "file type is not accepted from an unverified publisher (" + (ext || "no extension") + ")");
      continue;
    }
    if (buf.length > MAX_ANY_BYTES) add(file, "larger than 5 MiB");

    if (isImage) {
      if (!looksLikeImage(ext, buf)) add(file, "content does not match its image extension");
      continue;
    }

    if (buf.length > MAX_TEXT_BYTES) add(file, "larger than 256 KiB (" + Math.round(buf.length / 1024) + " KiB)");
    if (buf.includes(0)) {
      add(file, "contains a NUL byte, so it is not a text file");
      continue;
    }
    const text = decodeUtf8(buf);
    if (text === null) {
      add(file, "is not valid UTF-8");
      continue;
    }
    if (text.startsWith("#!")) add(file, "starts with a shebang line");

    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      for (const pattern of TEXT_PATTERNS) {
        if (pattern.re.test(lines[i])) add(file + ":" + (i + 1), pattern.label + ": " + lines[i].trim().slice(0, 100));
      }
    }

    if (ext === ".json") {
      try {
        JSON.parse(text);
      } catch (err) {
        add(file, "is not valid JSON: " + (err as Error).message);
      }
    }

    if (ext === ".md") {
      const linkRe = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
      const prose = stripCodeBlocks(text);
      let match: RegExpExecArray | null;
      while ((match = linkRe.exec(prose)) !== null) {
        const target = match[1].split("#")[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        const resolved = resolve(dir, dirname(file), decodeURI(target));
        if (resolved !== resolve(dir) && !resolved.startsWith(resolve(dir) + sep)) {
          add(file, "link leaves the plugin folder: " + target);
        } else if (!existsSync(resolved)) {
          add(file, "link target is not in the plugin folder: " + target);
        }
      }
    }

    const isComponent =
      (parts[0] === "skills" && name === "SKILL.md") ||
      ((parts[0] === "commands" || parts[0] === "agents") && ext === ".md");
    if (isComponent) {
      const front = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
      if (!front) {
        add(file, "has no YAML front matter");
      } else {
        const desc = /^description:[ \t]*(.*)$/m.exec(front[1]);
        if (!desc) {
          add(file, "front matter has no description");
        } else if (desc[1].trim().startsWith("[") || (desc[1].trim() === "" && /^description:[ \t]*\r?\n[ \t]*- /m.test(front[1]))) {
          add(file, "front matter description is a list, it must be one text value");
        } else if (!/^["']/.test(desc[1].trim()) && /: |:$| #/.test(desc[1])) {
          add(file, "front matter description has a colon or a hash and is not quoted, a strict YAML parser rejects it");
        }
        const toolsLine = TOOLS_LINE.exec(front[1]);
        if (toolsLine) {
          const tools = parseToolList(toolsLine[2]);
          if (tools === null) {
            add(file, "allowed-tools is not an inline list");
          } else {
            const extra = tools.filter((tool) => !DIRECTORY_TOOLS.includes(tool));
            if (extra.length > 0) add(file, "allowed-tools lists " + extra.join(", ") + "; the directory accepts only " + DIRECTORY_TOOLS.join(", "));
          }
        }
      }
    }
  }

  // Manifest
  const manifestRel = ".claude-plugin/plugin.json";
  if (!files.includes(manifestRel)) {
    add(manifestRel, "missing");
  } else {
    const manifest = readJson(join(dir, manifestRel));
    const name = String(manifest.name ?? "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)) add(manifestRel, "name must be lowercase letters, digits and hyphens: " + name);
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(manifest.version ?? ""))) add(manifestRel, "version is not a semantic version");
    if (expectVersion !== null && String(manifest.version) !== expectVersion) {
      add(manifestRel, "version is " + String(manifest.version) + ", expected " + expectVersion);
    }
    if (typeof manifest.description !== "string" || manifest.description.trim() === "") add(manifestRel, "description missing");
    const author = manifest.author as { name?: unknown } | undefined;
    if (!author || typeof author !== "object" || typeof author.name !== "string") add(manifestRel, "author.name missing");
    for (const key of FORBIDDEN_MANIFEST_KEYS) {
      if (key in manifest) add(manifestRel, "declares " + key + ", which needs code the directory edition cannot ship");
    }
    for (const [key, value] of Object.entries(manifest)) {
      if (typeof value === "string" && /(^|[\\/])\.\.([\\/]|$)/.test(value)) add(manifestRel, key + " points outside the plugin folder");
    }
    if (!files.includes("LICENSE") && typeof manifest.license !== "string") add(".", "no LICENSE file and no license in the manifest");
  }

  // README
  if (!files.includes("README.md")) {
    add("README.md", "missing");
  } else {
    const words = stripCodeBlocks(readFileSync(join(dir, "README.md"), "utf8")).split(/\s+/).filter(Boolean).length;
    if (words < MIN_README_WORDS) add("README.md", "only " + words + " words outside code blocks, the minimum is " + MIN_README_WORDS);
  }

  return findings;
}

function summarize(dir: string): void {
  const files = walk(dir);
  const byExt = new Map<string, number>();
  let bytes = 0;
  for (const file of files) {
    const ext = extname(file).toLowerCase() || "(none)";
    byExt.set(ext, (byExt.get(ext) ?? 0) + 1);
    bytes += statSync(join(dir, file)).size;
  }
  const types = [...byExt.entries()].sort().map(([ext, n]) => ext + " x" + n).join(", ");
  console.log(files.length + " files, " + Math.round(bytes / 1024) + " KiB: " + types);
}

// ============================================================================
// MAIN
// ============================================================================

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    out: join(ROOT, "dist", "directory"),
    checkOnly: null,
    expectVersion: null,
    config: join(ROOT, "source", "directory.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) fail("missing value after " + arg);
      return value;
    };
    if (arg === "--out") opts.out = resolve(next());
    else if (arg === "--check-only") opts.checkOnly = resolve(next());
    else if (arg === "--expect-version") opts.expectVersion = next();
    else if (arg === "--config") opts.config = resolve(next());
    else fail("unknown argument: " + arg);
  }
  return opts;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const target = opts.checkOnly ?? opts.out;

  if (opts.checkOnly === null) {
    const config = readJson(opts.config) as unknown as DirectoryConfig;
    build(config, opts.out);
    console.log("Built " + toPosix(relative(ROOT, target)) + " from the repository root.");
  }

  const findings = gate(target, opts.expectVersion);
  summarize(target);
  if (findings.length > 0) {
    console.error("\nDirectory gate: " + findings.length + " finding(s)");
    for (const finding of findings) console.error("  " + finding);
    process.exit(1);
  }
  console.log("Directory gate: passed.");
}

main();
