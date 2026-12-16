# ScaleGuard IaC

A **TypeScript / Node.js Shift-Left Infrastructure Cost-Scaling Analyzer, Policy Gate & Multi-Tier Compute Router** (`scaleguard`). Inspects Kubernetes (`HorizontalPodAutoscaler`, `Deployment`, `PodDisruptionBudget`, Karpenter `NodePool`) and Terraform HCL (`aws_autoscaling_group`, `aws_eks_node_group`, `aws_lambda_provisioned_concurrency_config`, `aws_appautoscaling_target`) configs before deployment, projects steady/diurnal/spike monthly spend, emits **SARIF 2.1.0** & PR Markdown cost-diff gates, and solves **Serverless vs Spot vs Reserved** traffic routing crossovers.

---

## Architecture

```mermaid
flowchart LR
    IAC[K8s YAML + Karpenter + Terraform HCL] --> PARSE[Multi-Format IaC AST/YAML Parser]
    PARSE --> RULES[Policy Engine SG001-SG010 + Remediation Patches]
    PARSE --> EST[3-Regime Monthly Cost Band Estimator]
    RULES --> OUT[Terminal / JSON / SARIF 2.1.0 / PR Markdown Gate]
    EST --> DIFF[PR Base-vs-Head Cost-Regression Gate]
    RTE[Workload Telemetry: RPS, Latency, Memory] --> MTR[Multi-Tier Marginal Cost Router & FaaS Crossover Solver]
```

---

## Policy Rules Implemented

| Rule | Scope | Hazard Detected |
|---|---|---|
| `SG001` | Kubernetes HPA | Missing or aggressive `scaleDown.stabilizationWindowSeconds` causing thrashing |
| `SG002` | Kubernetes HPA | Unbounded `maxReplicas` creating runaway scale-out spend exposure |
| `SG003` | Karpenter `NodePool` | Spot-only capacity pool lacking `on-demand` fallback |
| `SG004` | Karpenter `NodePool` | Fewer than 3 Spot instance families (correlated eviction risk) |
| `SG005` | Kubernetes HPA | High `minReplicas` paired with overly low CPU target utilization |
| `SG006` | Kubernetes Deployment | Missing `resources.requests` or >4x CPU limit/request slack |
| `SG007` | Karpenter `NodePool` | Missing `disruption.consolidationPolicy` or CPU ceiling |
| `SG008` | Kubernetes HPA + PDB | Multi-replica autoscaled service missing `PodDisruptionBudget` |
| `SG009` | Terraform Lambda | Static 24/7 provisioned concurrency without `aws_appautoscaling_target` |
| `SG010` | Terraform ASG / EKS | 100% On-Demand scaling group lacking `mixed_instances_policy` / Spot |

---

## Quickstart

```bash
git clone https://github.com/rishav-raj-quant/scaleguard-iac.git
cd scaleguard-iac

npm install
npm run build
npm test
```

### CLI Commands

```bash
# Audit naive IaC manifests and emit Markdown report
node dist/src/cli.js analyze examples/naive --format markdown

# Emit GitHub Code Scanning SARIF 2.1.0
node dist/src/cli.js analyze examples/naive --format sarif > scaleguard.sarif

# PR Cost-Impact Gate comparing naive vs hardened K8s configs
node dist/src/cli.js diff examples/naive/k8s-scaling.yaml examples/hardened/k8s-scaling.yaml

# Compute Serverless (FaaS) vs Spot vs On-Demand breakeven curve
node dist/src/cli.js crossover --duration-ms 120 --memory-mb 512

# Simulate optimal traffic routing across Reserved, Spot, On-Demand, and FaaS
node dist/src/cli.js route-sim --rps 650 --duration-ms 85 --reserved-rps 250
```
