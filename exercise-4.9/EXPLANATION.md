# Exercise 4.9: Staging and production

The project now runs in two environments managed by ArgoCD:

| | Staging | Production |
|---|---|---|
| Namespace | `staging` | `production` |
| Deployed when | Every commit to `main` | A tag like `v1.2.0` is pushed |
| Image tag | `main-<commit sha>` | The Git tag, e.g. `v1.2.0` |
| Broadcaster | Only logs messages | Sends to Discord / the webhook |
| Database backup | None | Daily, as in exercise 3.10 |

## Kustomize base and overlays

```
base/
  kustomization.yaml       everything both environments share
  manifests/
  config/project-config.env
overlays/
  staging/kustomization.yaml       namespace, image tags, and the staging differences
  production/kustomization.yaml    namespace and image tags
```

The base is the full project without a namespace or image tags. Each overlay says "take the base and change only this". Nothing is copy-pasted, so a fix to a manifest in `base/` reaches both environments.

### The staging overlay

```yaml
namespace: staging

resources:
  - ../../base

configMapGenerator:
  - name: project-config
    behavior: merge
    literals:
      - BROADCAST_TARGET=log

patches:
  - patch: |-
      apiVersion: batch/v1
      kind: CronJob
      metadata:
        name: todo-backup
      $patch: delete
```

- **`behavior: merge`** takes the base's `project-config` and overrides one value. Staging's broadcaster gets `BROADCAST_TARGET=log`; all other settings come from the base.
- **`$patch: delete`** removes the `todo-backup` CronJob from staging's output. The base still contains it, so production keeps its backups.

To see exactly what each environment gets:

```powershell
kubectl kustomize overlays\staging
kubectl kustomize overlays\production
```

In the staging output, there is no `todo-backup`, and the ConfigMap has `BROADCAST_TARGET: log`.

### Broadcaster "log" mode

The broadcaster got a new target, `log`: it logs every message it receives and sends nothing. This is a deliberate setting, not just a missing webhook URL. Even if someone creates `broadcaster-secret` in `staging` by mistake, staging still cannot post to the real chat channel.

## The two workflows

### `release-staging.yaml`: push to main

1. Build the 4 images, tagged `main-<sha>`.
2. In `overlays/staging`, `kustomize edit set image` for each.
3. Commit `overlays/staging/kustomization.yaml` to `main`.

ArgoCD's `todo-staging` application follows `overlays/staging` on `main` and deploys it.

### `release-production.yaml`: push of a tag `v*`

1. Check out the **tagged** commit and build the images from it, tagged with the Git tag (`v1.2.0`).
2. Check out **`main`** into a second folder, `release`. The tag points to a fixed commit, and you cannot commit "onto a tag"; the new production image tag must be written to `main`, where ArgoCD reads it.
3. Update `overlays/production/kustomization.yaml` there and commit it to `main`.

ArgoCD's `todo-production` application follows `overlays/production` on `main`.

So both environments' desired state lives on `main`. The only difference is **which file** each workflow updates, and **when**.

Both workflows share `concurrency: group: release-commit`, so a tag push and a main push never commit at the same moment. `pull: --rebase --autostash` handles the rest.

### Why production images are rebuilt from the tag

Production could reuse the staging image of the same commit. Rebuilding from the tag is simpler and always correct, even if the tag points to a commit that was never built for staging. The image name `v1.2.0` also shows directly which release is running.

## The ArgoCD applications

`argocd/staging.yaml` and `argocd/production.yaml` are identical except for `path` and the namespace. Both use `CreateNamespace=true`.

## Setup

1. Replace `PROJECT_ID` in both overlays and `GITHUB_USER/GITHUB_REPO` in both files in `argocd/`.
2. If exercise 4.8's `todo-project` application exists, delete it so the old `project` namespace is not managed anymore:

   ```powershell
   kubectl delete -n argocd application todo-project
   ```

3. Create the Secrets in both namespaces, as the exercise allows:

   ```powershell
   kubectl create namespace staging
   kubectl create namespace production
   kubectl apply -n staging -f secrets\postgres-secret.yaml
   kubectl apply -n production -f secrets\postgres-secret.yaml
   kubectl create secret generic broadcaster-secret -n production --from-literal=WEBHOOK_URL="<webhook-url>"
   kubectl create secret generic storage-sa-key -n production --from-file=key.json=key.json
   ```

   Staging needs neither the webhook nor the storage key. Use different database passwords for the two environments if you like; each namespace has its own Postgres anyway.

4. Register both applications:

   ```powershell
   kubectl apply -n argocd -f argocd\staging.yaml -f argocd\production.yaml
   ```

5. Push to `main` to get the first staging release, then tag a production release:

   ```powershell
   git push origin main
   git tag v1.0.0
   git push origin v1.0.0
   ```

Until each environment's first release, its overlay has the placeholder tag `initial`, and the pods show `ImagePullBackOff`. That clears once the first workflow run commits real tags.

## Test

- Push a change to `main`: only `todo-staging` updates in ArgoCD. `kubectl get deploy -n staging -o wide` shows `main-<sha>`; production is untouched.
- Create a todo in staging: no chat message, and the broadcaster logs `Broadcast target is log, message not forwarded`.
- `kubectl get cronjob -n staging` shows `todo-reminder` only; `-n production` shows `todo-reminder` and `todo-backup`.
- Push a tag `v1.0.1`: only `todo-production` updates, to images tagged `v1.0.1`.
