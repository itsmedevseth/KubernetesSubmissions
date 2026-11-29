# Exercise 4.5: Marking todos as done

Todos can now be marked as done. todo-backend has a new endpoint `PUT /todos/<id>`, and the page shows two lists, **Todo** and **Done**, with a **Mark as done** button next to each open todo.

This builds on exercise 4.2 (probes and the break button are still there).

## The API

```
PUT /todos/9b1c3e4a-2f6d-4c8b-a1e7-5d3f9c2b8a10
Content-Type: application/json

{"done": true}
```

Response `200` with the updated todo:

```json
{"id":"9b1c3e4a-...","text":"Learn Kubernetes","done":true,"createdAt":"2026-11-28T09:12:44.103Z"}
```

| Situation | Response |
|---|---|
| Updated | `200` with the todo |
| No todo with that id | `404 Todo not found` |
| The id is not a UUID | `404 Todo not found` |
| `done` missing or not `true`/`false` | `400 "done" must be a boolean` |
| Any method other than `PUT` on `/todos/<id>` | `405 Method not allowed` |

### Why PUT

The exercise asks for `PUT`. PUT means "set this resource's state to this value", and it is **idempotent**: sending `{"done": true}` twice leaves the todo in the same state as sending it once. A double click or a retried request does no harm. The request carries the new value (`"done": true`) rather than an action like "toggle", for the same reason: two toggles would undo each other.

The same endpoint can also mark a todo as not done again with `{"done": false}`, though the page does not offer a button for it.

### The SQL

```sql
UPDATE todos SET done = $1 WHERE id = $2 RETURNING id, text, done, created_at AS "createdAt"
```

- Parameters (`$1`, `$2`) keep it safe from SQL injection, as in exercise 2.8.
- `RETURNING` gives back the updated row in the same statement. If no row matched, the result is empty and the API answers `404`.
- The `done` column has existed since exercise 2.8, so no database migration is needed. Existing todos keep `done = false`.

### Why the id is checked first

The `id` column is a Postgres `UUID`. Sending something like `/todos/abc` straight to the database would make Postgres reject the value with an error, which the backend would turn into a `500 Internal server error`. Checking the UUID format first turns that into a clean `404`, and keeps junk requests out of the error logs.

### Logging

Every update is logged in the structured format from exercises 2.10 and 3.12:

```json
{"severity":"INFO","level":"info","message":"Todo updated","id":"9b1c...","done":true,"text":"Learn Kubernetes"}
```

In Cloud Logging: `jsonPayload.message="Todo updated"`.

## The page

- Open todos are listed under **Todo**, each with a **Mark as done** button.
- Clicking it sends the `PUT` and reloads the lists; the todo moves to **Done**, shown struck through.
- If the request fails, the error appears in the same place as other errors.

The todo text is still inserted with `textContent`, so a todo containing HTML is shown as text, not run (see exercise 2.2).

## Routing

No Ingress change was needed. The rule for `/todos` uses `pathType: Prefix`, which matches `/todos` and everything below it, such as `/todos/9b1c...`. In exercise 2.2 the local Traefik Ingress used `Exact`; there, this endpoint would have needed a rule change.

## Run it

Push to `main` (or any branch for a branch environment); the pipeline builds and deploys.

Test the API directly:

```powershell
$todos = Invoke-RestMethod http://<ingress-address>/todos
$id = $todos[0].id
Invoke-RestMethod -Method Put -Uri "http://<ingress-address>/todos/$id" -ContentType "application/json" -Body '{"done": true}'
```

Test the error cases:

```powershell
Invoke-WebRequest -Method Put -Uri "http://<ingress-address>/todos/not-a-uuid" -ContentType "application/json" -Body '{"done": true}' -SkipHttpErrorCheck
Invoke-WebRequest -Method Put -Uri "http://<ingress-address>/todos/$id" -ContentType "application/json" -Body '{"done": "yes"}' -SkipHttpErrorCheck
```

The first returns `404`, the second `400`. (`-SkipHttpErrorCheck` needs PowerShell 7; in Windows PowerShell 5.1, the error is shown as an exception instead.)
