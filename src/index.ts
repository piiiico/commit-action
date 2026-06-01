import * as core from "@actions/core";
import * as github from "@actions/github";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

const COMMIT_MARKER = "<!-- commit-dependency-trust -->";

interface AuditResult {
  name: string;
  ecosystem: string;
  score: number | null;
  maintainers: number | null;
  weeklyDownloads: number | null;
  ageYears: number | null;
  daysSinceLastPublish: number | null;
  riskFlags: string[];
  error?: string;
}

function parseCargoToml(content: string): string[] {
  const deps: string[] = [];
  let inDeps = false;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.match(/^\[(.*dependencies.*)\]$/)) {
      inDeps = true;
      continue;
    }
    if (trimmed.startsWith("[") && !trimmed.includes("dependencies")) {
      inDeps = false;
      continue;
    }
    if (inDeps) {
      const match = trimmed.match(/^([a-zA-Z0-9_-]+)\s*=/);
      if (match) deps.push(match[1]!);
    }
  }
  return deps;
}

function parseCargoLock(content: string): string[] {
  const deps: string[] = [];
  let inPackage = false;
  let currentName = "";
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "[[package]]") {
      inPackage = true;
      currentName = "";
      continue;
    }
    if (inPackage) {
      const nameMatch = trimmed.match(/^name\s*=\s*"([^"]+)"/);
      if (nameMatch) {
        currentName = nameMatch[1]!;
        deps.push(currentName);
      }
    }
  }
  return [...new Set(deps)];
}

function parseGoMod(content: string): string[] {
  const deps: string[] = [];
  let inRequire = false;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "require (") {
      inRequire = true;
      continue;
    }
    if (trimmed === ")" && inRequire) {
      inRequire = false;
      continue;
    }
    if (inRequire) {
      const match = trimmed.match(/^([^\s]+)\s+/);
      if (match && !match[1]!.startsWith("//")) {
        deps.push(match[1]!);
      }
    }
    // Single-line require
    const singleMatch = trimmed.match(/^require\s+([^\s]+)\s+/);
    if (singleMatch) deps.push(singleMatch[1]!);
  }
  return deps;
}

function parseGoSum(content: string): string[] {
  const deps = new Set<string>();
  for (const line of content.split("\n")) {
    const match = line.match(/^([^\s]+)\s+/);
    if (match && match[1] && !match[1].startsWith("//")) {
      // Remove version suffix like /v2
      deps.add(match[1].replace(/\/go\.mod$/, ""));
    }
  }
  return [...deps];
}

function resolvePackages(): { names: string[]; ecosystem: string } {
  const manual = core.getInput("packages");
  const ecosystem = core.getInput("ecosystem") || "auto";
  const max = parseInt(core.getInput("max-packages") || "20", 10);
  const includeDev = core.getInput("include-dev-dependencies") === "true";
  const packagesFile = core.getInput("packages-file");

  if (manual.trim()) {
    const names = manual.split(",").map((p) => p.trim()).filter(Boolean).slice(0, max);
    return { names, ecosystem };
  }

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();

  // If explicit file path given, use that
  if (packagesFile) {
    const filePath = join(workspace, packagesFile);
    if (!existsSync(filePath)) {
      core.warning(`packages-file '${packagesFile}' not found`);
      return { names: [], ecosystem };
    }
    const content = readFileSync(filePath, "utf8");
    const fileName = packagesFile.split("/").pop() || "";

    if (fileName === "package.json") {
      const pkg = JSON.parse(content);
      const deps = Object.keys(pkg.dependencies || {});
      const devDeps = includeDev ? Object.keys(pkg.devDependencies || {}) : [];
      return { names: [...deps, ...devDeps].slice(0, max), ecosystem: "npm" };
    }
    if (fileName === "requirements.txt") {
      const names = content.split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"))
        .map((l) => l.split(/[>=<!~;\[]/)[0]!.trim())
        .filter(Boolean)
        .slice(0, max);
      return { names, ecosystem: "pypi" };
    }
    if (fileName === "Cargo.toml") {
      return { names: parseCargoToml(content).slice(0, max), ecosystem: "cargo" };
    }
    if (fileName === "Cargo.lock") {
      return { names: parseCargoLock(content).slice(0, max), ecosystem: "cargo" };
    }
    if (fileName === "go.mod") {
      return { names: parseGoMod(content).slice(0, max), ecosystem: "golang" };
    }
    if (fileName === "go.sum") {
      return { names: parseGoSum(content).slice(0, max), ecosystem: "golang" };
    }
    core.warning(`Unrecognized packages-file format: ${fileName}`);
    return { names: [], ecosystem };
  }

  // Auto-detection: try each manifest in priority order
  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(pkg.dependencies || {});
    const devDeps = includeDev ? Object.keys(pkg.devDependencies || {}) : [];
    const names = [...deps, ...devDeps].slice(0, max);
    core.info(`Auto-detected ${names.length} npm packages from package.json`);
    return { names, ecosystem: ecosystem === "auto" ? "npm" : ecosystem };
  }

  const cargoPath = join(workspace, "Cargo.toml");
  if (existsSync(cargoPath)) {
    const content = readFileSync(cargoPath, "utf8");
    const names = parseCargoToml(content).slice(0, max);
    core.info(`Auto-detected ${names.length} Cargo crates from Cargo.toml`);
    return { names, ecosystem: "cargo" };
  }

  const goModPath = join(workspace, "go.mod");
  if (existsSync(goModPath)) {
    const content = readFileSync(goModPath, "utf8");
    const names = parseGoMod(content).slice(0, max);
    core.info(`Auto-detected ${names.length} Go modules from go.mod`);
    return { names, ecosystem: "golang" };
  }

  const reqPath = join(workspace, "requirements.txt");
  if (existsSync(reqPath)) {
    const lines = readFileSync(reqPath, "utf8").split("\n");
    const names = lines
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"))
      .map((l) => l.split(/[>=<!~;\[]/)[0]!.trim())
      .filter(Boolean)
      .slice(0, max);
    core.info(`Auto-detected ${names.length} PyPI packages from requirements.txt`);
    return { names, ecosystem: "pypi" };
  }

  return { names: [], ecosystem };
}

async function callAuditAPI(
  apiUrl: string,
  packages: string[],
  ecosystem: string,
  apiKey?: string
): Promise<AuditResult[]> {
  const body = JSON.stringify({ packages, ecosystem });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  const res = await fetch(`${apiUrl}/api/audit`, {
    method: "POST",
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Audit API returned ${res.status}: ${text}`);
  }

  const data = (await res.json()) as { count: number; results: AuditResult[] };
  return data.results ?? [];
}

function formatDownloads(n: number | null): string {
  if (!n) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(0)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}K`;
  return String(n);
}

function isCritical(flags: string[]): boolean {
  return flags.some((f) => f === "CRITICAL" || f.startsWith("CRITICAL"));
}

function isHigh(flags: string[]): boolean {
  return flags.some((f) => f === "HIGH" || f.startsWith("HIGH"));
}

function ecosystemLabel(ecosystem: string): string {
  switch (ecosystem) {
    case "cargo": return "Owners";
    case "golang": return "Contributors";
    case "pypi": return "Maintainers";
    default: return "Publishers";
  }
}

function buildSummary(results: AuditResult[], ecosystem: string): {
  markdown: string;
  hasCritical: boolean;
  criticalCount: number;
  criticalPackages: string[];
} {
  const maintainerLabel = ecosystemLabel(ecosystem);

  const rows = results.map((r) => {
    const flags = r.riskFlags ?? [];
    const critical = isCritical(flags);
    const high = isHigh(flags);
    const icon = r.error
      ? "⚪"
      : critical
      ? "🔴 CRITICAL"
      : high
      ? "🟠 HIGH"
      : flags.length
      ? `🟡 ${flags[0]}`
      : "🟢 OK";
    const age = r.ageYears ? `${r.ageYears.toFixed(1)}y` : "—";
    const score = r.score != null ? String(r.score) : "—";
    const maint = r.maintainers != null ? String(r.maintainers) : "—";
    return `| \`${r.name}\` | ${icon} | ${score} | ${maint} | ${formatDownloads(r.weeklyDownloads)} | ${age} |`;
  });

  const critical = results.filter((r) => isCritical(r.riskFlags ?? []));
  const hasCritical = critical.length > 0;
  const criticalPackages = critical.map((r) => r.name);

  const headline = hasCritical
    ? `🔴 **${critical.length} CRITICAL** — sole maintainer + high download volume. Same risk profile as the axios (April 2026) supply chain attacks.\n\nCritical: ${criticalPackages.map((p) => `\`${p}\``).join(", ")}`
    : results.some((r) => isHigh(r.riskFlags ?? []))
    ? `🟠 **HIGH risk** packages found — monitor closely.`
    : "🟢 All packages pass behavioral commitment checks.";

  const table = [
    `| Package | Risk | Score | ${maintainerLabel} | Downloads/wk | Age |`,
    "|---------|------|-------|-------------|--------------|-----|",
    ...rows,
  ].join("\n");

  const markdown = `${COMMIT_MARKER}
## 🔍 Dependency Trust Audit

${table}

${headline}

> Scored by [Commit](https://getcommit.dev) — behavioral commitment signals for supply chain risk.
> **CRITICAL** = sole maintainer + high download volume (historically exploited attack targets).
> [Learn more](https://getcommit.dev/audit)`;

  return { markdown, hasCritical, criticalCount: critical.length, criticalPackages };
}

async function postOrUpdatePRComment(
  token: string,
  markdown: string
): Promise<void> {
  const ctx = github.context;
  if (!ctx.payload.pull_request) return;

  const octokit = github.getOctokit(token);
  const prNumber = ctx.payload.pull_request.number;
  const { owner, repo } = ctx.repo;

  const comments = await octokit.rest.issues.listComments({ owner, repo, issue_number: prNumber, per_page: 100 });
  const existing = comments.data.find((c) => c.body?.includes(COMMIT_MARKER));

  if (existing) {
    await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body: markdown });
    core.info(`Updated PR comment #${existing.id}`);
  } else {
    await octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber, body: markdown });
    core.info("Posted PR comment");
  }
}

async function run(): Promise<void> {
  const apiUrl = core.getInput("api-url") || "https://poc-backend.amdal-dev.workers.dev";
  const failOnCritical = core.getInput("fail-on-critical") !== "false";
  const commentOnPR = core.getInput("comment-on-pr") !== "false";
  const token = core.getInput("github-token");
  const apiKey = core.getInput("api-key") || "";

  const { names: packages, ecosystem } = resolvePackages();

  if (packages.length === 0) {
    core.warning("No packages found to audit. Supports: package.json, Cargo.toml, go.mod, requirements.txt — or set 'packages' input manually.");
    return;
  }

  core.info(`Auditing ${packages.length} ${ecosystem} packages via ${apiUrl}...`);
  if (apiKey) {
    core.info("Using API key for authenticated requests");
  }

  const results = await callAuditAPI(apiUrl, packages, ecosystem, apiKey || undefined);
  const { markdown, hasCritical, criticalCount, criticalPackages } = buildSummary(results, ecosystem);

  core.info(markdown);

  // Write step summary
  if (process.env.GITHUB_STEP_SUMMARY) {
    const fs = await import("fs");
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }

  // Set outputs
  core.setOutput("has-critical", String(hasCritical));
  core.setOutput("critical-count", String(criticalCount));
  core.setOutput("audit-summary", markdown);

  // Post PR comment
  if (commentOnPR && token && github.context.eventName === "pull_request") {
    await postOrUpdatePRComment(token, markdown);
  }

  if (hasCritical && failOnCritical) {
    core.setFailed(`${criticalCount} CRITICAL package(s): ${criticalPackages.join(", ")}. Set fail-on-critical: false to continue.`);
  } else if (hasCritical) {
    core.warning(`${criticalCount} CRITICAL package(s) found (fail-on-critical: false).`);
  }
}

run().catch((err) => core.setFailed(String(err)));
