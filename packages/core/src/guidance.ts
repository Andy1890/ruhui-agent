import type { InstructionSource } from "./context.js";

const skillNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ruleFilePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/;
const skillWhens = ["always", "model", "manual"] as const;
const ruleApplies = ["always", "model", "path", "manual"] as const;

export type SkillWhen = (typeof skillWhens)[number];
export type RuleApply = (typeof ruleApplies)[number];

export type SkillRecord = {
  name: string;
  description: string;
  when: SkillWhen;
  path: string;
  absolutePath: string;
  origin: "user" | "project";
  body: string;
};

export type RuleRecord = {
  name: string;
  description: string;
  apply: RuleApply;
  paths: readonly string[];
  path: string;
  absolutePath: string;
  origin: "user" | "project";
  body: string;
};

export type Guidance = {
  skills: SkillRecord[];
  rules: RuleRecord[];
};

export function guidancePath(value: string): string {
  const text = value.replaceAll("\\", "/");
  const unc = /^\/\/[^/]+\/[^/]+/.exec(text);
  const drive = /^[A-Za-z]:/.exec(text);
  const absolute = text.startsWith("/") || drive !== null || unc !== null;
  let prefix = "";
  let rest = text;
  if (unc) {
    prefix = unc[0];
    rest = text.slice(unc[0].length);
  } else if (drive) {
    prefix = drive[0].toUpperCase();
    rest = text.slice(drive[0].length);
  }
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length > 0) {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  if (drive) {
    return segments.length === 0 ? `${prefix}/` : `${prefix}/${segments.join("/")}`;
  }
  if (unc) {
    return segments.length === 0 ? prefix : `${prefix}/${segments.join("/")}`;
  }
  if (text.startsWith("/")) {
    return `/${segments.join("/")}`;
  }
  return segments.join("/");
}

export function discoverGuidance(input: {
  home: string;
  workspace: string;
  source: InstructionSource;
  namedSkills?: readonly string[];
  namedRules?: readonly string[];
}): Guidance {
  const namedSkills = new Set(input.namedSkills ?? []);
  const namedRules = new Set(input.namedRules ?? []);
  const skills = new Map<string, SkillRecord>();
  for (const skill of loadSkills(input.home, "user", input.source)) {
    skills.set(skill.name, skill);
  }
  for (const skill of loadSkills(joinGuidance(input.workspace, [".ruhui"]), "project", input.source)) {
    skills.set(skill.name, skill);
  }
  const rules = [
    ...loadRules(joinGuidance(input.home, ["rules"]), "user", input.source),
    ...loadRules(joinGuidance(input.workspace, [".ruhui", "rules"]), "project", input.source),
  ];
  return {
    skills: [...skills.values()]
      .filter((skill) => skill.when !== "manual" || namedSkills.has(skill.name))
      .sort((left, right) => compareName(left.name, right.name)),
    rules: rules.filter((rule) => rule.apply !== "manual" || namedRules.has(rule.name)),
  };
}

export function presentGuidance(found: Guidance): {
  always: { path: string; text: string; kind: "rule" | "skill" }[];
  skillIndex: { name: string; description: string; path: string; when: string }[];
  ruleIndex: { name: string; description: string; path: string; apply: string; paths: string[] }[];
  readable: { path: string }[];
} {
  const always = [
    ...found.rules
      .filter((rule) => rule.apply === "always" && rule.body !== "")
      .map((rule) => ({ path: rule.path, text: rule.body, kind: "rule" as const })),
    ...found.skills
      .filter((skill) => skill.when === "always" && skill.body !== "")
      .map((skill) => ({ path: skill.path, text: skill.body, kind: "skill" as const })),
  ];
  return {
    always,
    skillIndex: found.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      path: skill.path,
      when: skill.when,
    })),
    ruleIndex: found.rules.map((rule) => ({
      name: rule.name,
      description: rule.description,
      path: rule.path,
      apply: rule.apply,
      paths: [...rule.paths],
    })),
    readable: [...found.skills, ...found.rules]
      .filter((item) => item.origin === "user")
      .map((item) => ({ path: item.absolutePath })),
  };
}

export function ruleMatchesPath(relativePath: string, patterns: readonly string[]): boolean {
  const path = guidancePath(relativePath).replace(/^\.\//, "");
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    if (pattern === "") {
      continue;
    }
    if (globMatch(path, pattern)) {
      matched = !negated;
    }
  }
  return matched;
}

function loadSkills(root: string, origin: "user" | "project", source: InstructionSource): SkillRecord[] {
  const directory = joinGuidance(root, ["skills"]);
  const names = source.entries(directory);
  if (!names) {
    return [];
  }
  const found: SkillRecord[] = [];
  for (const name of [...names].sort(compareName)) {
    if (!skillNamePattern.test(name)) {
      continue;
    }
    const absolutePath = joinGuidance(directory, [name, "SKILL.md"]);
    const text = source.read(absolutePath);
    if (text === null || text === "") {
      continue;
    }
    const parsed = parseSkill(text, name);
    if (!parsed) {
      continue;
    }
    found.push({
      ...parsed,
      origin,
      absolutePath,
      path: origin === "project" ? `.ruhui/skills/${name}/SKILL.md` : absolutePath,
    });
  }
  return found;
}

function loadRules(directory: string, origin: "user" | "project", source: InstructionSource): RuleRecord[] {
  const names = source.entries(directory);
  if (!names) {
    return [];
  }
  const found: RuleRecord[] = [];
  for (const filename of [...names].sort(compareName)) {
    if (!ruleFilePattern.test(filename)) {
      continue;
    }
    const name = filename.slice(0, -3);
    const absolutePath = joinGuidance(directory, [filename]);
    const text = source.read(absolutePath);
    if (text === null || text === "") {
      continue;
    }
    const parsed = parseRule(text, name);
    if (!parsed) {
      continue;
    }
    found.push({
      ...parsed,
      origin,
      absolutePath,
      path: origin === "project" ? `.ruhui/rules/${filename}` : absolutePath,
    });
  }
  return found;
}

function parseSkill(text: string, directoryName: string): Omit<SkillRecord, "path" | "absolutePath" | "origin"> | null {
  const document = splitFrontmatter(text);
  if (!document) {
    return null;
  }
  const name = scalar(document.fields.name) ?? directoryName;
  const when = scalar(document.fields.when);
  if (name !== directoryName || !skillNamePattern.test(name) || !isSkillWhen(when)) {
    return null;
  }
  const description = scalar(document.fields.description) ?? "";
  return { name, description, when, body: document.body };
}

function parseRule(text: string, name: string): Omit<RuleRecord, "path" | "absolutePath" | "origin"> | null {
  const document = splitFrontmatter(text);
  if (!document) {
    return null;
  }
  const apply = scalar(document.fields.apply);
  if (!isRuleApply(apply)) {
    return null;
  }
  const paths = stringList(document.fields.paths);
  if (apply === "path" && paths.length === 0) {
    return null;
  }
  return { name, description: scalar(document.fields.description) ?? "", apply, paths, body: document.body };
}

function splitFrontmatter(text: string): { fields: Record<string, string | string[]>; body: string } | null {
  const normalized = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const rest = normalized.slice(4);
  const end = rest.indexOf("\n---");
  if (end < 0) {
    return null;
  }
  const after = rest.slice(end + 4);
  if (after !== "" && !after.startsWith("\n")) {
    return null;
  }
  const fields = parseFields(rest.slice(0, end));
  if (!fields) {
    return null;
  }
  return { fields, body: after.startsWith("\n") ? after.slice(1) : "" };
}

function parseFields(raw: string): Record<string, string | string[]> | null {
  const fields: Record<string, string | string[]> = {};
  const lines = raw.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match) {
      return null;
    }
    const key = match[1];
    if (key in fields) {
      return null;
    }
    const value = match[2];
    if (value === "") {
      const items: string[] = [];
      index += 1;
      while (index < lines.length && /^\s+-\s+\S/.test(lines[index])) {
        items.push(unquote(lines[index].replace(/^\s+-\s+/, "").trim()));
        index += 1;
      }
      fields[key] = items;
      continue;
    }
    if (value.startsWith("[") && value.endsWith("]")) {
      fields[key] = value
        .slice(1, -1)
        .split(",")
        .map((item) => unquote(item.trim()))
        .filter((item) => item !== "");
      index += 1;
      continue;
    }
    fields[key] = value.trim();
    index += 1;
  }
  return fields;
}

function unquote(value: string): string {
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function scalar(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function stringList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== "");
  }
  if (typeof value === "string" && value !== "") {
    return [value];
  }
  return [];
}

function isSkillWhen(value: string | null): value is SkillWhen {
  return value !== null && (skillWhens as readonly string[]).includes(value);
}

function isRuleApply(value: string | null): value is RuleApply {
  return value !== null && (ruleApplies as readonly string[]).includes(value);
}

function globMatch(relativePath: string, pattern: string): boolean {
  const dirOnly = pattern.endsWith("/");
  const source = pattern.replaceAll("\\", "/").replace(/^\//, "").replace(/\/+$/, "");
  if (source === "") {
    return false;
  }
  const expression = globToRegExp(source, dirOnly);
  if (!expression) {
    return false;
  }
  const unanchored = !pattern.replace(/\/+$/, "").includes("/");
  if (unanchored) {
    const base = relativePath.split("/").pop() ?? relativePath;
    return expression.test(relativePath) || expression.test(base);
  }
  return expression.test(relativePath);
}

function globToRegExp(pattern: string, dirOnly: boolean): RegExp | null {
  let body = "";
  let index = 0;
  while (index < pattern.length) {
    if (pattern.startsWith("**/", index)) {
      body += "(?:.*/)?";
      index += 3;
      continue;
    }
    if (pattern.startsWith("**", index)) {
      body += ".*";
      index += 2;
      continue;
    }
    const char = pattern[index];
    if (char === "*") {
      body += "[^/]*";
    } else if (char === "?") {
      body += "[^/]";
    } else if ("\\^$+?.()|{}[]".includes(char)) {
      body += `\\${char}`;
    } else {
      body += char;
    }
    index += 1;
  }
  const suffix = dirOnly ? "(?:/.*)?" : "";
  try {
    return new RegExp(`^${body}${suffix}$`);
  } catch {
    return null;
  }
}

function joinGuidance(root: string, parts: readonly string[]): string {
  const base = guidancePath(root).replace(/\/$/, "");
  return guidancePath(`${base}/${parts.join("/")}`);
}

function compareName(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
