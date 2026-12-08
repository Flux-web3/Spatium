# SPATIUM on Telegram: production setup and runbook

**Scope.** One environment, `production`, on the normal Telegram Bot API, with your own Telegram account.
There is no test account, test server or staging until a paid plan allows separate projects. The bot is
**public**: anyone with the bot link can start it. There is no allowlist.

**What production does and does not do until you authorize more**

| Area | State | Controlled by |
| --- | --- | --- |
| Onboarding, bot commands, Mini App, owner/admin screens, owner notifications | On once you set the flags in step 6 | Operator flags |
| Public registration | On (`registration.open`) | Operator flag |
| Payments, invoices, trials, subscriptions, billing | **Locked off in code** | `SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true` (your written authorization) |
| Signal, market and performance publication | **Locked off in code**; screens show "Nothing published yet" | `SPATIUM_PUBLICATION_RIGHTS_APPROVED=true` once rights (#3) are approved |
| Mock, fixture or test data | **Never shown.** Production displays only production-mode publications, which the database restricts to exchange data | `ProductionPublicationsOnly`, migration 005 check |
| Market-data collection, trading, exchange accounts, withdrawals | Not part of this runtime | n/a |

Secrets live only in Render's dashboard (secret manager) and in GitHub environment secrets. Never paste a
token or password into chat, an issue, a commit or a document.

## 1. Database (Supabase)

Follow [deploy/supabase/README.md](../deploy/supabase/README.md): create the GitHub environment
`spatium-production` with its three secrets, then run **Actions → SPATIUM database → migrate**. A green run
means:

- migrations 001–013 are applied with recorded checksums;
- `spatium_app` exists;
- Supabase's API roles cannot reach any SPATIUM schema.

## 2. Bot (BotFather, from your own account)

1. In Telegram, open **@BotFather** and send `/newbot`. Choose a display name, then a username ending in
   `bot`. BotFather replies with the **token**. Do not forward it or paste it anywhere except Render (step 3).
2. Send `/setprivacy` → your bot → **Enable**. The bot only needs private chats.
3. Send `/setjoingroups` → **Disable**.
4. You configure the Mini App in step 5, once the service URL exists.

## 3. Web service (Render)

1. Render → New → **Blueprint** → this repository, branch `main`. Render reads `render.yaml`:
   - one Docker web service, `spatium`, on the `starter` plan in Frankfurt with one instance;
   - health check `/api/app/v1/health`;
   - a generated webhook secret.

   The Starter plan has a monthly cost; check Render's pricing page. It is needed because the Free plan
   sleeps after 15 minutes idle and has no shell.
2. Enter the dashboard-only values:

   | Key | Value |
   | --- | --- |
   | `SPATIUM_BOT_TOKEN` | Token from BotFather |
   | `SPATIUM_BOT_USERNAME` | Bot username, without `@` |
   | `SPATIUM_PRODUCT_DB_HOST` | `aws-<n>-eu-central-1.pooler.supabase.com`, from Supabase → Connect → Session pooler |
   | `SPATIUM_PRODUCT_DB_USER` | `spatium_app.xvlahjereqrwamjhnqhc` |
   | `SPATIUM_PRODUCT_DB_PASSWORD` | Same value as the GitHub secret `SPATIUM_PRODUCT_DB_PASSWORD` |
   | `SPATIUM_MINIAPP_URL` | `https://<service>.onrender.com/`, from the service page |
   | `SPATIUM_SUPPORT_CONTACT`, `SPATIUM_PAYSUPPORT_CONTACT` | Public support handle or address |

3. Deploy. The log must show these lines, and the health URL must answer `{"status":"ok",…}`:
   - `product_listening` with `"environment":"production"`;
   - `singleton_acquired`.

   If startup instead logs `product_role_refused`, the runtime is not using `spatium_app`. Fix the
   database user or re-run `migrate`.

## 4. Webhook (Render Shell)

Run these in Render → the service → Shell. Set an operator name first; every change is audited under it:

```sh
export SPATIUM_OPERATOR=<your-name>
node apps/product/dist/admin.js telegram preflight
node apps/product/dist/admin.js telegram webhook-set --confirm <bot_username> --release-authorization "<who authorized, date>"
node apps/product/dist/admin.js telegram status
```

Before calling Telegram, `webhook-set` checks the following, and refuses if any check fails:
- the URL is `https://…/telegram/webhook` on port 443, 80, 88 or 8443;
- a secret is set;
- `getMe` matches `--confirm` and `SPATIUM_BOT_USERNAME`.

It then registers four update types (`message`, `callback_query`, `pre_checkout_query`, `my_chat_member`),
keeps pending updates (no `drop_pending_updates`) and limits Telegram to 10 connections. Output never
contains the token or the secret.

## 5. Mini App (BotFather)

- `/mybots` → your bot → **Bot Settings → Configure Mini App → Enable Mini App**. Enter the same URL as
  `SPATIUM_MINIAPP_URL`.
- `/mybots` → your bot → **Bot Settings → Menu Button**. Use the same URL and the label `SPATIUM`.

## 6. Open the product (Render Shell)

```sh
node apps/product/dist/admin.js flag product.enabled on --reason "production launch"
node apps/product/dist/admin.js flag registration.open on --reason "public use"
node apps/product/dist/admin.js flag telegram.delivery.enabled on --reason "bot replies"
node apps/product/dist/admin.js flags
```

Turning `payments.enabled` or any publication flag on is refused, with exit code 3, until the matching
authorization variable is set.

## 7. Register yourself as owner

1. In your own Telegram account, open the bot and send `/start`. Accept the terms.
2. Send `/myid`. The bot replies with your numeric Telegram ID.
3. In Render Shell, run:

   ```sh
   node apps/product/dist/admin.js bootstrap-owner --telegram-id <id> --reason "first owner"
   ```

   This runs once only. It needs an operator identity, an existing active account, and no owner yet. It
   holds a transaction lock and writes an audit record. `/start` and anything a client sends can never
   grant a role.
4. Close the Mini App and reopen it from the menu button. **Admin** appears for the owner.

## 8. Operations

| Task | Command (Render Shell) |
| --- | --- |
| Look up a user (no payment secrets) | `node apps/product/dist/admin.js user --telegram-id <id>` |
| Grant or remove support/admin | `node apps/product/dist/admin.js role <userId> admin on --owner-telegram-id <your id> --reason "…"` |
| Erase a user's personal data | `node apps/product/dist/admin.js erase-user --telegram-id <id> --reason "…"` |
| Remove the webhook (pause the bot) | `node apps/product/dist/admin.js telegram webhook-remove --confirm <bot_username>` |
| Retention | Automatic sweep: processed updates 14 d, idle or revoked sessions 7 d, finished outbox messages 30 d |
| Backups | GitHub Actions daily encrypted backup with a restore test (deploy/supabase/README.md) |
| Restart recovery | Updates are stored before they are acknowledged, and processed exactly once. A restart resumes pending work. A second instance waits for the singleton lock and exits after 3 minutes |

Exit codes: 0 done, 1 error, 2 usage, 3 refused or a failed check.

## Still needed before a commercial launch (owner decisions)

- **Payments.** Real Telegram Stars invoices start only after `SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=true`.
  Verify the full path first with one owner purchase and its `refundStarPayment`, with your explicit
  approval of that charge.
- **Publication.** Rights (#3) are not yet approved, and VIE-008 is not qualified. Nothing is published, so
  signal and performance screens stay empty.
- **Upgrade path.** A paid Supabase plan brings managed backups or point-in-time recovery and a separate
  staging project. Set `SPATIUM_PRODUCT_ENVIRONMENT=staging` there: staging locks commercial and
  publication flags in code.
