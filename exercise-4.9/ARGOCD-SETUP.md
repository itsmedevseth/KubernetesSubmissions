# One-time setup: ArgoCD

Shared by exercises 4.7 to 4.10. Commands are for PowerShell, run against the GKE cluster.

## 1. Install ArgoCD

```powershell
kubectl create namespace argocd
kubectl apply -n argocd --server-side -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl get pods -n argocd -w
```

Wait until all pods are `Running`. `--server-side` avoids an error with ArgoCD's very large CRDs, which are too big for the normal client-side apply annotation.

## 2. Open the web UI

```powershell
kubectl patch svc argocd-server -n argocd -p '{\"spec\": {\"type\": \"LoadBalancer\"}}'
kubectl get svc argocd-server -n argocd -w
```

Wait for `EXTERNAL-IP`, then open `https://<EXTERNAL-IP>`. The browser warns about the certificate, because ArgoCD uses a self-signed one; continue anyway.

A LoadBalancer costs money and exposes the login page to the internet. A cheaper and more private option is port-forwarding whenever you need the UI:

```powershell
kubectl port-forward svc/argocd-server -n argocd 8080:443
```

and open https://localhost:8080.

## 3. Log in

User `admin`. The password is base64-encoded in a Secret. In PowerShell:

```powershell
$encoded = kubectl get secret argocd-initial-admin-secret -n argocd -o jsonpath="{.data.password}"
[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
```

Change the password under **User Info** after logging in, then delete the initial secret:

```powershell
kubectl delete secret argocd-initial-admin-secret -n argocd
```

## 4. Repository access

ArgoCD reads your GitHub repository. For a **public** repository, nothing is needed.

For a **private** repository, add it under **Settings > Repositories > Connect repo**, using HTTPS with a GitHub fine-grained personal access token that has read-only **Contents** access to that repository only.

## 5. Allow GitHub Actions to commit

The GitOps workflows commit the new image tags back to Git. In each repository that a workflow pushes to: **Settings > Actions > General > Workflow permissions > Read and write permissions**. (Exercise 4.10 uses a deploy key instead; see its explanation.)

## 6. GitHub Actions no longer needs cluster access

From exercise 4.7 on, GitHub Actions only builds and pushes images; ArgoCD, running inside the cluster, does the deploying. The service account from `GITHUB-SETUP.md` therefore no longer needs `roles/container.admin`. Remove it:

```powershell
gcloud projects remove-iam-policy-binding <your-project-id> --role="roles/container.admin" --member="serviceAccount:github-actions-sa@<your-project-id>.iam.gserviceaccount.com"
```

`roles/artifactregistry.writer` is all it needs now. If the GitHub credentials ever leaked, an attacker could push images but not touch the cluster. This is the "better security" point from the course material in practice.

The push-based workflows from Chapter 4 (`main.yaml`, `delete-environment.yaml`) are not used anymore. Two systems deploying the same resources would fight each other.
