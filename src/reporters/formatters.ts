import path from "node:path";
import type { AnalysisReport, CostDiffReport, PolicyFinding } from "../types.js";

function sarifLevel(sev: PolicyFinding["severity"]): "error" | "warning" | "note" {
  if (sev === "error") return "error";
  if (sev === "warning") return "warning";
  return "note";
}

export function formatSarif(report: AnalysisReport): string {
  const uniqueRules = new Map<string, PolicyFinding>();
  for (const f of report.findings) {
    if (!uniqueRules.has(f.ruleId)) uniqueRules.set(f.ruleId, f);
  }

  const sarifObj = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "ScaleGuard IaC",
            version: "0.1.0",
            informationUri: "https://github.com/rishav-raj-quant/scaleguard-iac",
            rules: [...uniqueRules.values()].map((f) => ({
              id: f.ruleId,
              name: f.title,
              shortDescription: { text: f.title },
              help: { text: f.remediation },
            })),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: sarifLevel(f.severity),
          message: { text: `${f.message} Remediation: ${f.remediation}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: path.relative(process.cwd(), f.file).replaceAll("\\", "/") || f.file },
                region: { startLine: 1 },
              },
            },
          ],
        })),
      },
    ],
  };

  return JSON.stringify(sarifObj, null, 2);
}

export function formatMarkdownReport(report: AnalysisReport): string {
  const s = report.summary;
  const lines: string[] = [
    "## ScaleGuard IaC Cost-Scaling Audit",
    "",
    `| Metric | Value |`,
    `|---|---|`,
    `| Files Scanned | ${s.filesScanned} |`,
    `| Scaling Resources Parsed | ${s.resourcesParsed} |`,
    `| Monthly Cost Band (Min / Expected / Spike) | $${s.minMonthlyUsd.toFixed(2)} / **$${s.expectedMonthlyUsd.toFixed(2)}** / $${s.spikeMonthlyUsd.toFixed(2)} |`,
    `| Estimated Monthly Preventable Waste | **$${s.estimatedMonthlyWasteUsd.toFixed(2)}/mo** |`,
    `| Findings (Error / Warn / Info) | ${s.errorCount} / ${s.warningCount} / ${s.infoCount} |`,
    "",
  ];

  if (report.findings.length > 0) {
    lines.push("### Policy Findings", "", "| Rule | Severity | Resource | Waste ($/mo) | Summary |", "|---|---|---|---|---|");
    for (const f of report.findings) {
      lines.push(
        `| \`${f.ruleId}\` | ${f.severity.toUpperCase()} | \`${f.resourceKind}/${f.resourceName}\` | $${f.estimatedMonthlyWasteUsd.toFixed(2)} | ${f.message} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function formatMarkdownDiff(diff: CostDiffReport): string {
  const sign = diff.monthlyDeltaUsd >= 0 ? "+" : "";
  const lines = [
    "## ScaleGuard PR Cost-Impact Gate",
    "",
    `| Metric | Value |`,
    `|---|---|`,
    `| Base Expected Monthly Spend | $${diff.baseExpectedMonthlyUsd.toFixed(2)} |`,
    `| Head Expected Monthly Spend | $${diff.headExpectedMonthlyUsd.toFixed(2)} |`,
    `| Monthly Cost Delta | **${sign}$${diff.monthlyDeltaUsd.toFixed(2)} (${sign}${diff.monthlyDeltaPct.toFixed(1)}%)** |`,
    `| Burst Spike Delta | ${diff.spikeDeltaUsd >= 0 ? "+" : ""}$${diff.spikeDeltaUsd.toFixed(2)} |`,
    `| New Findings Introduced | ${diff.newFindings.length} |`,
    `| Findings Resolved | ${diff.resolvedFindings.length} |`,
  ];
  return lines.join("\n");
}

export function formatTerminalReport(report: AnalysisReport): string {
  const s = report.summary;
  const out: string[] = [
    `ScaleGuard IaC Audit :: ${report.targetPath}`,
    `Scanned ${s.filesScanned} file(s), parsed ${s.resourcesParsed} scaling resource(s).`,
    `Monthly Cost Band: min=$${s.minMonthlyUsd.toFixed(2)} | expected=$${s.expectedMonthlyUsd.toFixed(2)} | spike=$${s.spikeMonthlyUsd.toFixed(2)}`,
    `Preventable Waste: $${s.estimatedMonthlyWasteUsd.toFixed(2)}/mo | Findings: ${s.errorCount} error, ${s.warningCount} warn, ${s.infoCount} info`,
    "",
  ];
  for (const f of report.findings) {
    out.push(`[${f.severity.toUpperCase()}] ${f.ruleId} (${f.resourceKind}/${f.resourceName}): ${f.message}`);
    out.push(`  -> Fix: ${f.remediation} (est. savings $${f.estimatedMonthlyWasteUsd.toFixed(2)}/mo)`);
  }
  return out.join("\n");
}
