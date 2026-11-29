param(
    [Parameter(Mandatory = $true)][string]$ProjectId,
    [string]$Region = "europe-north1",
    [string]$Repo = "dwk-repo",
    [string]$Tag = "3.5",
    [string[]]$Apps = @("todo-app", "todo-backend", "todo-reminder")
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$registry = "$Region-docker.pkg.dev/$ProjectId/$Repo"

foreach ($app in $Apps) {
    $image = "$registry/${app}:$Tag"
    Write-Host "==> Building $image"
    docker build --platform linux/amd64 -t $image ".\$app"
    if ($LASTEXITCODE -ne 0) { throw "docker build failed for $image" }

    Write-Host "==> Pushing $image"
    docker push $image
    if ($LASTEXITCODE -ne 0) { throw "docker push failed for $image" }
}
