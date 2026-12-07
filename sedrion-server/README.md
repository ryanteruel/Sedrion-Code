# Sedrion server setup

## Database migration

Before deploying the dashboard features, apply
`../supabase/migrations/202611300001_dashboard_features.sql` to the project's Supabase
PostgreSQL database using the Supabase SQL Editor. The server requires the new
settings, cleaner, activity, and tagged-test-reading columns created by this
migration.

## Render environment

Configure these values in the Render Web Service environment:

- `DATABASE_URL`: the current Supabase PostgreSQL connection string.
- `SESSION_SECRET`: a long, random value used to sign login sessions.
- `GOOGLE_MAPS_API_KEY`: optional; restrict it to the Maps Embed and Street View
  Metadata APIs and the production site's referrer.
- `SMTP_USER` and `SMTP_PASS`: optional Gmail SMTP credentials for assignment
  and alert email.
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`: optional
  Twilio credentials for SMS notifications.

Set the admin notification address and phone in the Settings page. Email and SMS
alerts remain disabled unless enabled there. Do not commit provider credentials
or database connection strings to the repository.

The database connection previously embedded in the server source should be
considered exposed. Rotate its password in Supabase, then replace it with the
new value in Render's `DATABASE_URL` before deploying.

## Production environment variables (Render)

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Required. Signs login cookies. |
| `DATABASE_URL` | Required. Supabase Postgres connection string. Login sessions are stored here in the `user_sessions` table (created automatically). |
| `SUPABASE_URL` | e.g. `https://<project>.supabase.co`. With the key below, photos are stored in Supabase Storage instead of Render's temporary disk. |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key (Supabase → Project Settings → API). Keep it secret; server-side only. |
| `SUPABASE_BUCKET` | Optional, default `sedrion-photos`. Create it in Supabase → Storage and mark it **Public**. |
| `MQTT_URL` | Hosted broker URL. When it isn't localhost the server does not try to start a local Mosquitto. |
| `NTFY_MEASUREMENT_MINUTES` | Optional, default `30`. How often routine readings are pushed to ntfy; `0` sends only "needs clearing" alerts. |

Self-registered accounts are always created as **cleaner**; admins change roles in Accounts after approving.
Password resets require choosing a new password (8+ characters); each code allows 5 tries.
