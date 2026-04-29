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

function resolvePackages(): { names: string[]; ecosystem: string } {
  const manual = core.getInput("packages");
  const ecosystem = core.getInput("ecosystem") || "auto";
  const max = parseInt(core.getInput("max-packages") || "20", 10);
  const includeDev = core.getInput("include-dev-dependencies") === "true";

  if (manual.trim()) {
    const names = manual.split(",").map((p) => p.trim()).filter(Boolean).slice(0, max);
    return { names, ecosystem };
  }

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();

  const pkgPath = join(workspace, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const deps = Object.keys(pkg.dependencies || {});
    const devDeps = includeDev ? Object.keys(pkg.devDependencies || {}) : [];
    const names = [...deps, ...devDeps].slice(0, max);
    core.info(`Auto-detected ${names.length} packages from package.json`);
    return { names, ecosystem: ecosystem === "auto" ? "npm" : ecosystem };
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
    core.info(`Auto-detected ${names.length} packages from requirements.txt`);
    return { names, ecosystem: "pypi" };
  }

  return { names: [], ecosystem };
}

async function callAuditAPI(
  apiUrl: string,
  packages: string[],
  ecosystem: string
): Promise<AuditResult[]> {
  const body = JSON.stringify({ packages, ecosystem });
  const res = await fetch(`${apiUrl}/api/audit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

function buildSummary(results: AuditResult[]): {
  markdown: string;
  hasCritical: boolean;
  criticalCount: number;
  criticalPackages: string[];
} {
  const rows = results.map((r) => {
    const flags = r.riskFlags ?? [];
    const isCritical = flags.includes("CRITICAL");
    const isHigh = flags.includes("HIGH");
    const icon = r.error ? "⚪" : isCritical ? "🔴 CRITICAL" : isHigh ? "🟠 HIGH" : flags.length ? `🟡 ${flags.join(", ")}` : "🟢 OK";
    const age = r.ageYears ? `${r.ageYears.toFixed(1)}y` : "—";
    const score = r.score != null ? String(r.score) : "—";
    const maint = r.maintainers != null ? String(r.maintainers) : "—";
    return `| \`${r.name}\` | ${icon} | ${score} | ${maint} | ${formatDownloads(r.weeklyDownloads)} | ${age} |`;
  });

  const critical = results.filter((r) => r.riskFlags?.includes("CRITICAL"));
  const hasCritical = critical.length > 0;
  const criticalPackages = critical.map((r) => r.name);

  const headline = hasCritical
    ? `🔴 **${critical.length} CRITICAL** — sole maintainer + high download volume. Same risk profile as the axios (April 2026) supply chain attacks.\n\nCritical: ${criticalPackages.map((p) => `\`${p}\``).join(", ")}`
    : results.some((r) => r.riskFlags?.includes("HIGH"))
    ? `🟠 **HIGH risk** packages found — monitor closely.`
    : "🟢 All packages pass behavioral commitment checks.";

  const table = [
    "| Package | Risk | Score | Maintainers | Downloads/wk | Age |",
    "|---------|------|-------|-------------|--------------|-----|",
    ...rows,
  ].join("\n");

  const markdown = `${COMMIT_MARKER}
## 🔍 Dependency Trust Audit

${table}

${headline}

> Scored by [Commit](https://getcommit.dev) — behavioral commitment signals for supply chain risk.
> **CRITICAL** = sole maintainer + >10M weekly downloads (historically high-value attack targets).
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

  // Find existing comment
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

  const { names: packages, ecosystem } = resolvePackages();

  if (packages.length === 0) {
    core.warning("No packages found to audit. Add a package.json or set the 'packages' input.");
    return;
  }

  core.info(`Auditing ${packages.length} packages via ${apiUrl}...`);

  const results = await callAuditAPI(apiUrl, packages, ecosystem);
  const { markdown, hasCritical, criticalCount, criticalPackages } = buildSummary(results);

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
