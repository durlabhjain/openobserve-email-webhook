# openobserve-mailer

A small Bun service that receives OpenObserve alert webhooks and sends them as formatted email (Eta templates, Nodemailer).

## Quick start (OpenObserve 1.2 or later)

### 1. Configure and start the bridge

```sh
bun install
openssl rand -hex 32 > tokens.txt
chmod 600 tokens.txt
```

Create `config.local.json` with your SMTP server and addresses:

```json
{
  "smtp": {
    "host": "smtp.example.com",
    "auth": { "user": "your-user", "pass": "your-password" }
  },
  "email": {
    "from": "alerts@example.com",
    "to": "oncall@example.com"
  }
}
```

```sh
chmod 600 config.local.json
bun start
```

The bridge listens on `127.0.0.1:5000` by default. See [Options](#options) to change it.

### 2. Create the OpenObserve destination

1. **Template:** create a **Webhook** template with this body (also in [examples/openobserve-webhook.json](examples/openobserve-webhook.json)):

   ```json
   {
     "to": "{to}",
     "subject_meta": {
       "alert_name": "{alert_name}",
       "org_name": "{org_name}",
       "stream_name": "{stream_name}",
       "alert_trigger_time_str": "{alert_trigger_time_str}",
       "alert_count": "{alert_count}",
       "alert_url": "{alert_url}"
     },
     "rows": "{rows}"
   }
   ```

   The email subject looks like this:

   ```text
   🔥 CRITICAL: Checkout API errors - [prod] stream: checkout_logs at 2026-12-08T14:30:00Z
   ```

   The email body starts with the match count, for example `25 matches, showing 10 records`, and an **Open in OpenObserve** link, followed by the records.

   **Naming tip:** OpenObserve does not send an environment or application name, so put them in names it already sends. Use an org per environment (`prod`, `staging`), or include the environment in stream or alert names (`prod_checkout_logs`, `Prod checkout errors`). The subject then identifies the source and you have nothing extra to configure.

2. **Destination:** create an **HTTP** destination that uses this template:
   - URL: `http://<bridge-host>:5000/alert-webhook`
   - Method: `POST`
   - Headers: `Authorization: Bearer <a token from tokens.txt>` and `Content-Type: application/json`

### 3. Configure each alert

1. Set **Row Template** type to **JSON** with this exact content:

   ```json
   {...row}
   ```

   Each email then shows every field of every matched record.
2. Optional: in **Advanced → Additional Variables**, add `to` to send this alert to a different address than `email.to`.
3. Send a destination test and check that the email arrives.

That completes the setup. Everything below is optional.

## Options

### Configuration files

Settings are loaded from `config.json` (the base settings, committed to the repository) and then from `config.local.json` (your overrides, gitignored). Put credentials only in `config.local.json`. `.env` files are not read. Restart the bridge after changing configuration, tokens, or templates.

Overrides merge recursively: settings you leave out keep their base values, while arrays, scalars, and `null` replace the base value. Because group order determines which group claims a field, a local `groups` object replaces the entire base mapping. Use `"groups": {}` to disable grouping by name, or omit it to inherit the base groups. The merged result is validated at startup. Unknown keys, wrong types, missing required values, and malformed JSON all stop startup, with error messages that name the field but do not show secret values.

| Setting | Description |
| --- | --- |
| `server.host`, `server.port` | Address the bridge listens on (default `127.0.0.1:5000`). |
| `server.idleTimeout` | HTTP idle timeout in seconds; `0` disables it, maximum 255. |
| `smtp.host`, `smtp.port` | SMTP server. |
| `smtp.encryption` | `starttls` (usually port 587), `ssltls` (usually port 465), or `none` (only for a trusted local relay). Certificate verification is always on. |
| `smtp.auth.user`, `smtp.auth.pass` | Optional. If you include `auth`, set both. |
| `smtp.pool`, `smtp.maxConnections` | SMTP connection pooling and the maximum number of simultaneous connections. |
| `smtp.connectionTimeout`, `smtp.greetingTimeout`, `smtp.socketTimeout` | SMTP timeouts in milliseconds. |
| `email.from` | Sender address for every email. |
| `email.to` | Default recipient. |
| `webhook.tokensFile` | Token file, either absolute or relative to the configuration file. |
| `expandJsonStrings` | Display fields that hold JSON text as structured data (see below). Defaults to `false`; the base `config.json` sets it to `true`. |
| `unflatten.levels`, `unflatten.separator` | Regroup fields that OpenObserve flattened, such as `request_method`, into sections (see below). `levels` is 0–10 and defaults to `0` (off). `separator` defaults to `_`. |
| `groups` | Named sections that collect chosen fields, shown at the top of each record (see below). Defaults to none. |
| `suppress` | Fields left out of the email, such as `["process", "dropped_error_count"]`. Defaults to none. |

### Tokens

`tokens.txt` has one bearer token per line. Blank lines and `#` comments are allowed. Each token must be at least 32 characters; generate random tokens rather than using passwords. To rotate a token, add the new one, update OpenObserve, then remove the old one.

### Recipients per alert

The `to` additional variable sets one recipient for that alert. When it is missing, blank, or left as the unresolved `{to}`, the bridge uses `email.to`. An invalid address returns HTTP 400. Only one address is supported, so use a mailing list to reach several people.

### Row templates

**Choosing fields or using OpenObserve before 1.2.** Instead of `{...row}`, list the fields you want in a JSON row template, as in [examples/openobserve-row.json](examples/openobserve-row.json):

```json
{
  "_timestamp": "{_timestamp}",
  "level": "{level}",
  "message": "{message}"
}
```

**Adding fields to the complete row.** Wrap the row in a larger object, for example `{"record": {...row}, "service": "{service}"}`. The email then shows `record` as its own section.

**Points to watch:**
- The Row Template type must be **JSON**. If it is **String**, each row arrives as text and the email shows it as a single `log_message` field.
- `{...row:100}` (truncation) is not supported.
- If a stream has a field literally named `...row`, OpenObserve uses that field's value instead of the complete row.
- On versions before 1.2, check that the destination test delivers `rows` as an array rather than as a string.

### Fields containing JSON text

With `expandJsonStrings` set to `true`, a field whose value is JSON text, such as `"{\"firstName\":\"A\"}"`, is displayed as a section with label/value rows, the same way as a native object. The bridge checks only the top-level fields of each row. Values that are not valid JSON objects or arrays are left as they are. Nested objects and arrays are displayed as indented JSON blocks.

### Fields flattened by OpenObserve

At ingestion, OpenObserve flattens nested objects so that each field can be searched: `{"request": {"method": "GET", "path": "/a"}}` is stored as `request_method` and `request_path`. Leave that as it is, because changing `ZO_INGEST_FLATTEN_LEVEL` affects every stream. To show the original grouping in the email, set `unflatten.levels`:

```json
"unflatten": { "levels": 1, "separator": "_" }
```

With `levels` set to `1`, `request_method` and `request_path` appear under a `request` section as `method` and `path`. With `2`, `request_headers_host` and `request_headers_agent` are also grouped as `headers` inside `request`. The rules that limit unwanted grouping:

- A prefix is grouped only when at least two fields share it, so a single `trace_id` stays as it is.
- A field named exactly the prefix joins the group under its own name: `severity` and `severity_number` appear as a `severity` section with `severity` and `number`. If two fields would have the same child name, as with `host` and `host_host`, the entire prefix stays flat to preserve both values.
- Names that start or end with the separator, such as `_timestamp`, are never split.

Because `_` also appears in ordinary names, fields such as `trace_id` and `trace_flags` are grouped as `trace`. Grouping happens after `expandJsonStrings`, so JSON text in a field like `request_body` is displayed as a JSON block inside the `request` section. Only the email changes; OpenObserve stores and searches the flat fields as before.

### Grouping and hiding fields

`groups` and `suppress` shape every alert in one place, without editing each alert's row template:

```json
"groups": {
  "user": ["username", "role"],
  "log": ["severity", "severity_number", "type", "instrumentation_library_name"],
  "source": ["host", "os", "service"]
},
"suppress": ["process", "dropped_error_count"]
```

A name matches a field with exactly that name or one that starts with the name and the `unflatten.separator`, so `process` hides `process_pid` and `process_owner`, and `service` gathers `service_name` and `service_instance_id`. A group's own name is also a member, so a `user` field goes into the `user` group. Fields keep their original names inside a group and appear in member order. Groups come first in the order written, groups with no matching fields are left out, and a field matched by two groups goes to the first. The other fields are unflattened as usual. Suppression happens before grouping, and only the email changes.

### Email templates

- `templates/subject.txt` is the subject line, for example `<%= it.meta.alert_name %>`. It always says `CRITICAL`, so edit it if your alerts have different severities.
- `templates/alert.eta` is the HTML body. Every email also includes a plain-text version.
- Alert metadata is available as `it.meta`. `alert_name`, `org_name`, and `stream_name` are required and must be at most 200 characters. `alert_trigger_time_str`, `alert_count`, and `alert_url` are optional. Anything empty or invalid is left out: a count that is not a whole number, or a URL that does not start with `http://` or `https://`.
- If your names cannot carry the environment (for example, an instance whose orgs and streams are shared across environments), add a fixed `"environment": "production"` to `subject_meta` in that instance's webhook template. The subject then starts with `🔥 CRITICAL [production]:`.
- You can add other values to `subject_meta`, such as OpenObserve variables like `{alert_type}`, `{alert_start_time}`, or `{alert_end_time}`, or an alert **Additional Variable** such as `"app": "{app}"`. Use them in either template as `it.meta.<name>`.

Templates are compiled once at startup and are trusted code, so never build them from request data.

### Network security

Bind `server.host` only to the network interface OpenObserve uses to reach the bridge. Use a firewall or reverse proxy to restrict source IPs, and use HTTPS across untrusted networks. The bridge checks bearer tokens only; it does not trust forwarded headers.

## Behavior

| Response | Meaning |
| --- | --- |
| 200 | The SMTP server accepted the message (this does not confirm it reached an inbox). |
| 400 | Invalid payload. |
| 401 | Missing or invalid token. |
| 413 / 415 | Request body too large / wrong content type. |
| 500 | Delivery failed. |

Records are never truncated. There is no queue and no deduplication, so retrying after an unclear SMTP result can send the same email twice. Request bodies are limited by Bun (128 MiB), and proxies and SMTP providers may set their own limits. On shutdown, the bridge finishes active requests before closing SMTP connections.

## Development

```sh
bun test
```

Tests use mocked delivery and do not send email.

- `index.mjs`: entry point.
- `src/config.mjs`: configuration loading and validation.
- `src/auth.mjs`: bearer tokens.
- `src/payload.mjs`: webhook validation and row normalization.
- `src/templates.mjs`: subject, HTML, and text rendering.
- `src/server.mjs`: HTTP server, SMTP, and shutdown.
