# Audit log

A permanent record of who did what, when, and to which device, location or organization. It protects CropWatch and its customers alike: when a setting changes, we can say who changed it, from where, and what it was before.

It exists because of a real gap. On 2026-11-24 two report templates lost their alert points. Supabase's edge logs showed that the change happened, but they keep only about 7 days and never name a user, because the API writes with the service-role key.

**Who can read it:** CropWatch staff only, through `GET /v1/admin/audit/*` and the web app's `/admin/audit` page.

**How long it is kept:** 3 years. A nightly job deletes older rows.

## What is recorded

| Recorded | Not recorded |
|---|---|
| Logins, failed logins, logouts | Ordinary page views and reads |
| Every create, update and delete through the API | Sensor data and other machine data (see the excluded tables in `045_audit_log.sql`) |
| Exports and downloads (report PDFs, the audit CSV) | Relay uplinks from TTI, push-token heartbeats, MCP tool calls (all read-only or machine traffic) |
| Requests the API refused (401, 403, 429) on routes that change things | |
| Sign-up, password reset, logout and token refresh, which go straight to Supabase Auth and never through the API | |
| Every row change made outside the API: SQL scripts, the onboarding tool, the alert service, CW-Reports | |
| Granting and revoking the [staff role](permission-model.md#staff-accounts) (`staff.grant`, `staff.revoke`) | |

## How it works

There are two layers, both in the `audit` schema, created by `supabase/updates/045_audit_log.sql`.

### `audit.row_changes`: what changed in the database

A trigger on every configuration and business table writes one row per INSERT, UPDATE or DELETE.
- It runs in the same transaction as the change, so a change can't happen without its record.
- An UPDATE keeps only the columns that changed, with their old and new values. A DELETE keeps the whole old row.
- Secret columns (API keys, invite token hashes, encrypted AppKeys, push tokens) are stored as a short `sha256:` fingerprint, never the value.

The trigger names the actor in this order:
1. **Headers the API sends with every database call.** Each request gets its own Supabase client from `SupabaseService.getClient()`, carrying four headers: `x-cw-request-id`, `x-cw-actor-id`, `x-cw-actor-email` and `x-cw-source: api`. PostgREST makes them readable in SQL as `current_setting('request.headers')`.
2. **An ops tag on a SQL session**, set as shown under [Rules for writers](#rules-for-writers).
3. **The database role and `application_name`**, when nothing else is set.

### `audit.events`: what someone did

One row per action. Each row holds:
- who did it: actor, staff flag and organization
- what they did and to what: action name, outcome (`success`, `denied` or `failed`), and the target (device, location, template id…)
- where it came from: client (`web`, `android`, `widget`, `api`), the browser's IP address and the user agent
- the request body with secrets removed (`audit-redaction.ts`: passwords, tokens, keys and codes become `[redacted]`), capped at 16 KB

The rows are written in three places:
- **`AuditInterceptor`** (global) handles every POST, PUT, PATCH and DELETE, plus GETs marked `@Audit`. It writes before the response goes out, because Vercel may freeze the function afterwards.
- **`AllExceptionsFilter`** handles write requests that a guard refused before the interceptor ran.
- **`audit.copy_auth_events()`** (pg_cron, every 5 minutes) copies Supabase Auth's own log as actions named `supabase.<action>`. API logins appear as `auth.login`, with IP and client.

The two tables share `request_id`. `GET /v1/admin/audit/requests/:requestId` returns one action together with every row it changed.

### Append-only

The tables can't be edited:
- anon, authenticated and service_role have no privileges on the `audit` schema.
- A trigger refuses UPDATE and TRUNCATE, and refuses DELETE of rows younger than 3 years, even from the SQL editor.
- Rows are written only through SECURITY DEFINER functions.

### Failure policy

- **Row trigger:** an error raises a Postgres WARNING and the business write goes ahead.
- **Action event:** if the write fails, the API logs `Audit event not recorded …` and the request still succeeds. Its row changes are already stored.

## Rules for writers

**API routes.** Every POST, PUT, PATCH and DELETE handler carries `@Audit('<thing>.<verb>', { targetType, targetParam, resultId })`, or `@NoAudit('<why>')` for heartbeats and machine traffic. `src/v1/audit/audit-coverage.spec.ts` fails the build otherwise. A GET that exports or downloads also gets `@Audit`.

**Extra facts.** When a handler or service knows more than the route does, call `annotateAudit({...})` from `src/v1/audit/request-context.ts`. For example, the login endpoint has no `request.user`, so `AuthService` names the person who signed in, or the email that failed.

**SQL by hand (ops scripts, fixes in the SQL editor).** Tag the session so every changed row carries a name and a reason:

```sql
BEGIN;
SET LOCAL cw.actor = 'kevin';
SET LOCAL cw.reason = '2026-12-01_fix_template_6.sql';
-- … changes …
COMMIT;
```

**Other services writing to Supabase.** Send `x-cw-source: <service-name>` with the client's global headers, for example supabase-py `ClientOptions(headers=...)`. Their rows then show the service instead of a bare `service_role`.

## Client address from the web app

The web app calls the API from its own server, so `req.ip` would be a Vercel address. The web server therefore forwards four headers:
- `x-cw-client: web`
- `x-cw-client-ip`: the browser's address
- `x-cw-client-ua`: the browser's user agent
- `x-cw-forward-key`: the value of `PRIVATE_CW_FORWARD_KEY`, which is set on both the API and the web app and nowhere else

Without a matching key the forwarded address and user agent are ignored, so nobody else can plant an address in the log. The Android app and the widget send `x-cw-client: android` / `widget`, and their real address is `req.ip`.

Rate limits for requests without a signed-in user (login, invite preview, account removal) count per this same address (`LimitPerClient` in `src/v1/common/guards/user-throttler.guard.ts`).

Every API response carries `x-request-id`. Quote it to find the request in the log.

## Reading the log

All the endpoints below are staff only:

| Endpoint | Use |
|---|---|
| `GET /v1/admin/audit/events` | Logins and actions. Filters: `from`, `to`, `actor_email` (part), `actor_user_id`, `actor_type`, `org_id`, `dev_eui`, `location_id`, `action` (prefix, e.g. `report_template.`), `outcome`, `source`, `client`, `target_type`, `target_id`, `request_id`. Session keep-alives (`supabase.token_refreshed`) are hidden unless `include_session_refresh=true`. |
| `GET /v1/admin/audit/row-changes` | Database changes. Filters: `table_name`, `op`, `template_id`, `dev_eui`, `org_id`, `location_id`, `request_id`, `actor_user_id`, `source`, `without_request=true` (changes made outside the API). |
| `GET /v1/admin/audit/requests/:requestId` | One action and every row it changed. |
| `GET /v1/admin/audit/events/export` | The same filters as `events`, as CSV (up to 10,000 rows). The export is itself recorded. |

Paging is newest first. Pass the `next.before_at` / `next.before_id` of one page to get the next.

Example: who removed the alert points from report template 6?

```
GET /v1/admin/audit/row-changes?table_name=cw_report_template_alert_points&template_id=6&op=DELETE
→ old_values shows each deleted alert point; request_id leads to the action:
GET /v1/admin/audit/requests/<request_id>
→ report_template.update by <email>, client web, IP …, at …
```

## Turning it on

1. Run `supabase/updates/045_audit_log.sql` in the SQL editor. It waits at most 5 seconds for each table lock and otherwise rolls back; if it does, run it again.
2. Run `supabase/updates/045_audit_log_smoke_test.sql`. It writes as the API would, checks what was recorded, and undoes everything by ending with an error: `AUDIT SMOKE TEST PASSED (N checks)` is the good result.
3. Set `PRIVATE_CW_FORWARD_KEY` to the same random value (`openssl rand -base64 32`) on the API and web app Vercel projects, then deploy both.
