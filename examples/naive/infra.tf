resource "aws_autoscaling_group" "worker_fleet" {
  name             = "worker-fleet"
  min_size         = 4
  max_size         = 24
  desired_capacity = 6
}

resource "aws_lambda_provisioned_concurrency_config" "webhook_warm" {
  function_name                     = "stripe-webhook-handler"
  qualifier                         = "prod"
  provisioned_concurrent_executions = 25
}
