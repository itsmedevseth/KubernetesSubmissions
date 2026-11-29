$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo add grafana https://grafana.github.io/helm-charts
helm repo update

helm upgrade --install prom prometheus-community/prometheus --namespace monitoring --create-namespace --values prom-values.yaml
if ($LASTEXITCODE -ne 0) { throw "prometheus install failed" }

helm upgrade --install loki grafana/loki --namespace monitoring --values loki-values.yaml
if ($LASTEXITCODE -ne 0) { throw "loki install failed" }

helm upgrade --install k8smon grafana/k8s-monitoring --namespace monitoring --values k8smon-values.yaml
if ($LASTEXITCODE -ne 0) { throw "k8s-monitoring install failed" }

helm upgrade --install grafana grafana/grafana --namespace monitoring --values grafana-values.yaml
if ($LASTEXITCODE -ne 0) { throw "grafana install failed" }

helm list --namespace monitoring
kubectl get pods --namespace monitoring
