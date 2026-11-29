# Todo project

A todo application running on Google Kubernetes Engine:

- **todo-app**: serves the web page and a cached random picture (stored on a persistent disk)
- **todo-backend**: REST API for todos (`GET /todos`, `POST /todos`), stores them in Postgres
- **Postgres**: StatefulSet with its own persistent disk
- **todo-reminder**: CronJob that adds a "Read <random Wikipedia article>" todo every hour

Deployment is automatic with GitHub Actions: `main` deploys to the `project` namespace, every other branch to a namespace of its own, and deleting a branch deletes its environment.

---

## DBaaS vs DIY: Cloud SQL or Postgres in the cluster?

There are two ways to run the project's database on Google Cloud:

- **DBaaS (Database as a Service)**: Google Cloud SQL for PostgreSQL. Google runs the database server; we get a connection address.
- **DIY (do it yourself)**: what this project does now. Postgres runs as a StatefulSet in our GKE cluster, and its data lives on a PersistentVolumeClaim that GKE turns into a Google persistent disk.

### Summary

| | Cloud SQL (DBaaS) | Postgres StatefulSet (DIY) |
|---|---|---|
| Initial setup work | Low for the database itself, but connecting from GKE needs extra setup (Auth Proxy or private IP, IAM) | Low once you know Kubernetes: a StatefulSet, a headless Service and a Secret |
| Initial cost | A separate instance billed per hour, even when idle | Disk only; CPU and memory come from nodes we already pay for |
| Ongoing cost | Higher; high availability roughly doubles it | Lower; high availability means running and paying for more replicas yourself |
| Maintenance | Google patches, upgrades minor versions, replaces failed hardware | We do all of it: image updates, major version upgrades, tuning, recovery |
| Backups | Automatic daily backups and point-in-time recovery, restored with one command or click | We build them ourselves (pg_dump CronJob, disk snapshots), and we must test restores |
| High availability | A checkbox: standby in another zone with automatic failover | Hard: needs replication and failover, realistically through an operator |
| Control | Limited: managed flags, approved extensions, no superuser | Full: any version, any extension, any configuration |
| Portability | Tied to Google Cloud | The same YAML runs on Docker Desktop, k3d, GKE or any other cluster |
| Per-branch environments | Slow and expensive (one instance per branch) or shared (one database per branch on one instance) | Free and automatic: every branch namespace gets its own Postgres |

### Initialization: work and cost

**Cloud SQL.** Creating the instance is one command or a form in the console, and Google provisions it in a few minutes. The work is in connecting to it from the cluster. The recommended way is the Cloud SQL Auth Proxy, which runs as a sidecar container next to the backend and needs IAM permissions, usually through Workload Identity. The alternative is a private IP, which requires VPC networking setup. Either way, Cloud SQL is extra infrastructure outside Kubernetes, created with `gcloud` or Terraform rather than with our manifests.

Cost starts as soon as the instance exists, whether it is used or not. The smallest shared-core instances cost in the order of 10 USD per month; an instance with a dedicated vCPU is several times more; enabling high availability roughly doubles the price; storage and backup storage are billed on top. (Prices change; check the Google Cloud pricing calculator for your region.)

**DIY.** We have already done this: `postgres.yaml` (headless Service and StatefulSet with a `volumeClaimTemplate`) and a Secret. It deploys together with the rest of the project through Kustomize and the pipeline, with no extra tools. The setup requires Kubernetes knowledge: StatefulSets, storage classes, readiness probes, and the Postgres 18 data directory change.

The extra cost is small: a persistent disk costs a few cents per GB per month, and Postgres uses CPU and memory on nodes that already exist. The hidden cost is that the database competes with the apps for node resources, so it needs proper requests and limits, and possibly bigger nodes.

### Maintenance

**Cloud SQL** takes most of the operational work away:

- Security patches and minor version upgrades are applied automatically in a maintenance window we choose.
- Failed hardware is replaced by Google.
- Major version upgrades are supported in place, from the console or one `gcloud` command.
- Monitoring, query insights and logs are built in.
- Storage can grow automatically.

**DIY** makes all of that our job:

- Updating the Postgres image when security patches come out, by changing the tag and rolling out.
- Major version upgrades: the data files of different major versions are incompatible, so an upgrade needs a dump and restore or `pg_upgrade`, done manually and carefully.
- Watching disk usage and expanding the PVC before it fills up.
- Tuning Postgres configuration ourselves.
- Noticing when the database is unhealthy; our only signal now is the readiness probe.

A production-grade DIY setup usually means installing a Postgres operator such as CloudNativePG, which automates replication, failover and backups. That is powerful but is another system to learn and maintain.

### Backups

**Cloud SQL:**

- Automated daily backups are on by default, with a retention period we choose (7 by default).
- Point-in-time recovery: restore the database to any second within the retention window, for example to just before someone ran a bad `DELETE`. This works because Cloud SQL continuously archives the transaction log.
- Restoring is one `gcloud sql backups restore` command or a click in the console.
- On-demand backups before risky changes, and cloning an instance for testing, are also one command.

**DIY:**

- Exercise 3.10 adds a daily `pg_dump` CronJob that uploads the dump to Google Cloud Storage. It works, but we wrote it, we must monitor that it keeps succeeding, and we must manage the storage permissions.
- `pg_dump` gives a snapshot of one moment. With daily backups, up to 24 hours of todos can be lost. Point-in-time recovery would need continuous WAL archiving with tools like pgBackRest or WAL-G, or an operator.
- Disk-level snapshots (`VolumeSnapshot`) are possible with GKE's storage driver, but a snapshot of a running database is only crash-consistent.
- Restoring is manual: download the dump, then `pg_restore` into a running Postgres.
- A backup that has never been restored is not a proven backup. With DIY, testing restores regularly is our responsibility.

### Other meaningful differences

- **Per-branch environments.** Our pipeline gives every branch a full copy of the project. With DIY, each branch automatically gets its own empty Postgres, created in seconds and deleted with the namespace. With Cloud SQL, a new instance per branch takes minutes to create and is billed separately; the practical alternative is one shared instance with a database per branch, which the pipeline would need to create and drop.
- **Lock-in.** Cloud SQL ties the project to Google Cloud. The DIY manifests run unchanged on Docker Desktop, where this project started.
- **Security responsibility.** Cloud SQL encrypts data, supports IAM database login and is patched by Google. With DIY, the Postgres container's security and the password Secret are fully ours.
- **Performance and noisy neighbours.** Cloud SQL has dedicated resources. In the cluster, Postgres shares nodes with other pods, and a busy app can slow the database down unless requests and limits are set correctly.

### Conclusion

For this course project, **DIY is the better fit**: it costs almost nothing extra, it is defined in the same manifests as the rest of the project, it runs locally and in the cloud, and it makes per-branch environments trivial. The todos are not valuable data, so daily `pg_dump` backups are enough.

For a production system with valuable data, **Cloud SQL is usually the better choice** unless the team has strong Kubernetes and Postgres operations skills. The extra monthly cost buys automatic backups with point-in-time recovery, high availability, and patching that nobody on the team has to remember. Running a database well is a job of its own; DBaaS lets the team spend that time on the application instead.

---

## Logs in Google Cloud

GKE sends every container's output to **Cloud Logging** automatically. todo-backend writes one JSON object per line, and Cloud Logging turns it into structured fields (`jsonPayload`), uses `message` as the summary line, and uses `severity` for the log level.

Log entry when a new todo is created:

![Cloud Logging entry for a created todo](docs/images/todo-created-log.png)

### Finding the logs

In the Google Cloud console, open **Logging > Logs Explorer** and run this query:

```
resource.type="k8s_container"
resource.labels.cluster_name="dwk-cluster"
resource.labels.namespace_name="project"
resource.labels.container_name="todo-backend"
jsonPayload.message="Todo created"
```

Or from the command line:

```powershell
gcloud logging read 'resource.type="k8s_container" AND resource.labels.namespace_name="project" AND resource.labels.container_name="todo-backend" AND jsonPayload.message="Todo created"' --limit=5 --freshness=1h
```

Other useful queries:

| Show | Query line to add |
|---|---|
| Rejected todos | `jsonPayload.message="Todo rejected"` |
| Warnings and errors only | `severity>=WARNING` |
| Failed requests | `jsonPayload.message="Request" AND jsonPayload.status>=400` |
| A branch environment | `resource.labels.namespace_name="feature-x"` |
