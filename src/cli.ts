#!/usr/bin/env node
import { analyzePath, diffReports } from "./estimator/costEstimator.js";
import {
  formatMarkdownDiff,
  formatMarkdownReport,
  formatSarif,
  formatTerminalReport,
} from "./reporters/formatters.js";
import { computeServerlessContainerCrossover, solveMultiTierRouting } from "./router/multiTierRouter.js";

function getFlag(args: string[], flag: string, fallback?: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

export function runCli(argv: string[]): number {
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "scaleguard - Shift-Left IaC Cost-Scaling Policy Analyzer & Multi-Tier Router",
        "",
        "Commands:",
        "  scaleguard analyze <path> [--format terminal|json|sarif|markdown] [--fail-on-error] [--max-monthly-usd <N>]",
        "  scaleguard diff <basePath> <headPath> [--format terminal|json|markdown] [--max-monthly-delta <N>]",
        "  scaleguard crossover [--duration-ms 120] [--memory-mb 512]",
        "  scaleguard route-sim [--rps 650] [--duration-ms 85] [--memory-mb 512] [--reserved-rps 250] [--max-spot-share 0.6]",
      ].join("\n"),
    );
    return 0;
  }

  if (cmd === "analyze") {
    const target = rest[0] && !rest[0].startsWith("-") ? rest[0] : ".";
    const format = getFlag(rest, "--format", "terminal");
    const report = analyzePath(target);

    if (format === "json") console.log(JSON.stringify(report, null, 2));
    else if (format === "sarif") console.log(formatSarif(report));
    else if (format === "markdown") console.log(formatMarkdownReport(report));
    else console.log(formatTerminalReport(report));

    const maxMonthlyStr = getFlag(rest, "--max-monthly-usd");
    const maxMonthly = maxMonthlyStr ? Number.parseFloat(maxMonthlyStr) : null;
    if (maxMonthly !== null && report.summary.expectedMonthlyUsd > maxMonthly) {
      console.error(`Budget gate failed: $${report.summary.expectedMonthlyUsd} > $${maxMonthly}`);
      return 2;
    }
    if (hasFlag(rest, "--fail-on-error") && report.summary.errorCount > 0) {
      return 1;
    }
    return 0;
  }

  if (cmd === "diff") {
    const basePath = rest[0];
    const headPath = rest[1];
    if (!basePath || !headPath) {
      console.error("Usage: scaleguard diff <basePath> <headPath>");
      return 1;
    }
    const base = analyzePath(basePath);
    const head = analyzePath(headPath);
    const diff = diffReports(base, head);
    const format = getFlag(rest, "--format", "markdown");

    if (format === "json") console.log(JSON.stringify(diff, null, 2));
    else console.log(formatMarkdownDiff(diff));

    const maxDeltaStr = getFlag(rest, "--max-monthly-delta");
    const maxDelta = maxDeltaStr ? Number.parseFloat(maxDeltaStr) : null;
    if (maxDelta !== null && diff.monthlyDeltaUsd > maxDelta) {
      console.error(`PR cost gate failed: delta +$${diff.monthlyDeltaUsd} exceeds +$${maxDelta}`);
      return 2;
    }
    return 0;
  }

  if (cmd === "crossover") {
    const durationMs = Number.parseFloat(getFlag(rest, "--duration-ms", "120") ?? "120");
    const memoryMb = Number.parseFloat(getFlag(rest, "--memory-mb", "512") ?? "512");
    const points = computeServerlessContainerCrossover(durationMs, memoryMb);
    console.log(JSON.stringify(points, null, 2));
    return 0;
  }

  if (cmd === "route-sim") {
    const rps = Number.parseFloat(getFlag(rest, "--rps", "650") ?? "650");
    const durationMs = Number.parseFloat(getFlag(rest, "--duration-ms", "85") ?? "85");
    const memoryMb = Number.parseFloat(getFlag(rest, "--memory-mb", "512") ?? "512");
    const reservedRpsCapacity = Number.parseFloat(getFlag(rest, "--reserved-rps", "250") ?? "250");
    const maxSpotShare = Number.parseFloat(getFlag(rest, "--max-spot-share", "0.6") ?? "0.6");
    const plan = solveMultiTierRouting({
      rps,
      durationMs,
      memoryMb,
      reservedRpsCapacity,
      maxSpotShare,
    });
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }

  console.error(`Unknown command: ${cmd}`);
  return 1;
}

const isMain = process.argv[1] && process.argv[1].endsWith("cli.js");
if (isMain) {
  process.exitCode = runCli(process.argv.slice(2));
}
