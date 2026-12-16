import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  analyzePath,
  computeServerlessContainerCrossover,
  diffReports,
  formatMarkdownReport,
  formatSarif,
  parseTerraformHcl,
  solveMultiTierRouting,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../../examples");

test("analyzePath detects naive K8s + Terraform cost & availability antipatterns", () => {
  const report = analyzePath(path.join(EXAMPLES_DIR, "naive"));
  assert.equal(report.summary.filesScanned, 2);
  assert.ok(report.summary.resourcesParsed >= 5);
  const ruleIds = new Set(report.findings.map((f) => f.ruleId));

  assert.ok(ruleIds.has("SG001"), "missing HPA scaleDown stabilization window");
  assert.ok(ruleIds.has("SG002"), "unbounded HPA maxReplicas");
  assert.ok(ruleIds.has("SG003"), "spot-only NodePool without on-demand fallback");
  assert.ok(ruleIds.has("SG004"), "insufficient spot SKU diversification");
  assert.ok(ruleIds.has("SG009"), "static Lambda provisioned concurrency");
  assert.ok(ruleIds.has("SG010"), "100% On-Demand Terraform ASG");
  assert.ok(report.summary.estimatedMonthlyWasteUsd > 100);
});

test("diffReports proves hardened IaC reduces spend and eliminates findings", () => {
  const base = analyzePath(path.join(EXAMPLES_DIR, "naive", "k8s-scaling.yaml"));
  const head = analyzePath(path.join(EXAMPLES_DIR, "hardened", "k8s-scaling.yaml"));
  const diff = diffReports(base, head);

  assert.ok(diff.monthlyDeltaUsd < 0, "hardened config must lower monthly cost");
  assert.equal(head.findings.length, 0, "hardened config should trigger zero findings");
  assert.ok(diff.resolvedFindings.length >= 4);
});

test("SARIF 2.1.0 and Markdown formatters emit valid structured artifacts", () => {
  const report = analyzePath(path.join(EXAMPLES_DIR, "naive"));
  const sarif = JSON.parse(formatSarif(report)) as { version: string; runs: Array<{ results: unknown[] }> };
  assert.equal(sarif.version, "2.1.0");
  assert.ok((sarif.runs[0]?.results.length ?? 0) >= 5);

  const md = formatMarkdownReport(report);
  assert.ok(md.includes("## ScaleGuard IaC Cost-Scaling Audit"));
  assert.ok(md.includes("SG003"));
});

test("Terraform HCL parser correlates aws_appautoscaling_target with provisioned Lambda", () => {
  const hcl = `
resource "aws_appautoscaling_target" "lambda_target" {
  service_namespace  = "lambda"
  resource_id        = "function:payments-worker:prod"
  scalable_dimension = "lambda:function:ProvisionedConcurrency"
}
resource "aws_lambda_provisioned_concurrency_config" "cfg" {
  function_name                     = "payments-worker"
  provisioned_concurrent_executions = 20
}`;
  const parsed = parseTerraformHcl(hcl, "main.tf");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.kind, "TerraformLambdaProvisioned");
  if (parsed[0]?.kind === "TerraformLambdaProvisioned") {
    assert.equal(parsed[0].hasAutoscalingTarget, true);
  }
});

test("multi-tier router and serverless-vs-container crossover identify breakeven regime", () => {
  const curve = computeServerlessContainerCrossover(120, 512, [1, 5, 25, 100, 400]);
  assert.equal(curve[0]?.cheapestTier, "serverless_faas");
  assert.equal(curve[curve.length - 1]?.cheapestTier, "spot");

  const plan = solveMultiTierRouting({
    rps: 650,
    durationMs: 85,
    memoryMb: 512,
    reservedRpsCapacity: 250,
    maxSpotShare: 0.6,
  });
  assert.ok(plan.savingsVsOnDemandPct > 25);
  assert.ok(plan.savingsVsServerlessPct > 20);
  const sumRps = plan.allocations.reduce((s, a) => s + a.routedRps, 0);
  assert.ok(Math.abs(sumRps - 650) < 0.1);

  const heavyPlan = solveMultiTierRouting({
    rps: 400,
    durationMs: 220,
    memoryMb: 1024,
    reservedRpsCapacity: 150,
    maxSpotShare: 0.6,
  });
  assert.ok(heavyPlan.savingsVsServerlessPct > 45);
});
