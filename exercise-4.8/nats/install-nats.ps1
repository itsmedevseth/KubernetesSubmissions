$ErrorActionPreference = "Stop"

helm repo add nats https://nats-io.github.io/k8s/helm/charts/
helm repo update

helm upgrade --install my-nats nats/nats --namespace nats --create-namespace --set promExporter.enabled=true
if ($LASTEXITCODE -ne 0) { throw "NATS install failed" }

kubectl rollout status statefulset/my-nats -n nats --timeout=300s
kubectl get pods,svc -n nats
