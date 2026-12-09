# SPATIUM admin website (Stage 12)

The admin panel is now its own website at **`/admin`** on the production service (currently
`https://spatium-mbym.onrender.com/admin`). It has been removed from the Telegram Mini App. It runs on the
same Render Free web service, so there is no second service, no extra cost and no separate deployment.

## What you can do there

| Page | Who | What |
|---|---|---|
| Overview | all staff | Counts: users, Pro users, active coupons, redemptions, delivery queue |
| Users | all staff (read) · admin, owner (changes) | Search by name, @username or Telegram id; grant or revoke Pro days; suspend and reinstate. The owner can also give or remove support/admin roles and erase a user's personal data |
| Coupons | all staff (read) · admin, owner (changes) | Create promotion codes, edit their terms, pause and resume them, send a code to a user through the bot, see who redeemed. See [Coupon codes](#coupon-codes) |
| Features | owner | Switch feature flags on and off. Flags locked by the release configuration (payments, commercial automation) are shown as locked and cannot be turned on here |
| Market scanner | all staff (read) · owner (changes) | Venue status and data freshness, collection status, publication audience (every registrant, owner only or nobody), latest surges and problems. The owner can switch venues off/on, change surge thresholds, and start forward-shadow tracking once. The migration 017 owner-risk decision is separately recorded in the append-only database event log; provider terms and permissions remain pending until the formal rights workflow records actual evidence. |
| System | all staff | Runtime: environment, Telegram intake mode, release locks, delivery and queue state |
| Audit log | all staff | Every change, by whom and when |
| Account | all staff | Your sessions (sign out of other devices); link or unlink a GitHub account |

Every change asks for a reason, and every change is written to the audit log.

## Coupon codes

A coupon code belongs to a **promotion** (for example "Launch week" or "Partner X"). Each person who
redeems it gets **SPATIUM Pro for a set number of days**, counted from the moment they redeem. A code never
takes or discounts a payment.

| Setting | Meaning | Editable later |
|---|---|---|
| Code | What users type, e.g. `SPX-7KQ2-M9XD` (leave empty to generate one) or your own, e.g. `LAUNCH-WEEK` | No: a code never changes |
| Promotion | What the code is for; shown to users who receive the code | Yes |
| Pro days per person | 1–366 | Yes |
| How many people can redeem it | Empty = no limit | Yes, but never below the number who already redeemed |
| Usable from | UTC date; empty = now. A future date schedules the code | Yes |
| Usable until | End of that UTC day; empty = no end | Yes |
| Internal note | Staff only | Yes |

- **Edits apply to future redemptions only.** People who already redeemed keep their access and its end
  date. Each edit records the old and new value of every changed setting in the audit log.
- **Pause / Resume.** A paused code cannot be redeemed; resuming makes it usable again within its terms.
  Access already granted is kept. To take access away from one person, revoke their grant on the user page.
- **Send to a user.** On a code's page, enter a user id (`usr_…`), Telegram id or `@username`. The bot
  messages them the promotion, the code, the number of Pro days and how to redeem it. A user gets a given
  code at most once. Sending is refused (with the reason shown) when the user has not started the bot,
  has blocked it, is suspended, already redeemed the code, or when the code is paused, scheduled, expired
  or used up, or when `coupons.redemption.enabled` is off.
- **Redeeming.** Users redeem in the Mini App (Account) or with `/redeem CODE` in the bot, once per code.
  Codes are case-insensitive and spaces or dashes are ignored.
- Codes are never deleted, so the redemption history stays complete.

## Signing in

- **Telegram** ("Log in with Telegram", OpenID Connect). Your Telegram account must already be a SPATIUM
  user with the support, admin or owner role.
- **GitHub** (optional). It only works for a GitHub account that has been linked to a staff user, either on
  the Account page after a Telegram sign-in or with the `link-github` admin workflow command (see below).
  GitHub sign-in never creates accounts and asks for no GitHub permissions; it only reads your public id.

Sessions end after 30 minutes without activity and after 8 hours at most. Changes need a sign-in from the
last 30 minutes; after that the panel asks you to sign in again before it makes a change.

## One-time owner setup

Nothing here goes into chat or into the repository. Each secret goes straight into Render's dashboard.

### 1. Telegram sign-in

The sign-in settings are in BotFather's **mini app**, not in the `/mybots` chat buttons (those show only
the old *Domain* setting, which SPATIUM does not use).

1. In Telegram, open the **@BotFather** chat and tap **Open** (bottom left, next to the message box).
2. In the mini app, choose your bot (**SPATIUM @SpatiumAi_bot**), then **Login Widget**.
3. Under **Redirect URIs**, tap **Add a Redirect URI** and enter exactly (no trailing slash):
   `https://spatium-mbym.onrender.com/admin/auth/telegram/callback`
4. Leave **Trusted Origins** and **Native Login** empty: the token exchange happens server to server, and
   there is no native app. Leave **Advanced → Signing Algorithm** at **RS256 (Default)**.
5. At the top of the same screen are the **Client ID** and the **Client Secret**. Copy the Client Secret.
6. In Render, open the **spatium** service → **Environment** → **Add Environment Variable**. Set the key to
   `SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET` and paste the Client Secret as the value. **Save, rebuild and deploy.**

The service uses the bot's numeric id (the part of the bot token before `:`) as the client id. If the Client
ID that BotFather shows is a different number, also add `SPATIUM_TELEGRAM_LOGIN_CLIENT_ID` with that number.

### 2. GitHub sign-in (optional, recommended as a fallback)

OAuth Apps belong to your personal GitHub account, not to the repository, so they are not under the
repository's **Settings**.

1. Open **https://github.com/settings/applications/new** while signed in to GitHub. This is your profile
   picture → **Settings** → **Developer settings** (last item in the menu) → **OAuth Apps** → **New OAuth App**.
   On a phone, if the page does not open, turn on **Desktop site** in the browser menu.
2. Fill in:
   - Application name: `SPATIUM admin`
   - Homepage URL: `https://spatium-mbym.onrender.com/admin`
   - Authorization callback URL: `https://spatium-mbym.onrender.com/admin/auth/github/callback`
3. Leave **Enable Device Flow** unticked, then click **Register application**.
4. Copy the **Client ID**, then click **Generate a new client secret** and copy the secret (GitHub shows it once).
5. In Render, open **Environment** and add:
   - `SPATIUM_GITHUB_CLIENT_ID` (the Client ID)
   - `SPATIUM_GITHUB_CLIENT_SECRET` (the secret)

   Then save and deploy.
6. Link your GitHub account to your owner user in one of two ways:
   - After signing in with Telegram, open **Account** → **Link GitHub**.
   - Run GitHub → **Actions** → **SPATIUM admin (production)** → **Run workflow**, with command
     `link-github`, your Telegram id in `telegram_id` and a reason. This links the GitHub account that runs
     the workflow, so it works even before Telegram sign-in is set up.

### 3. Switch on what should be live

Publication is no longer blocked by the release configuration (`SPATIUM_PUBLICATION_RIGHTS_APPROVED=true`).
Each publication flag still starts off. Turn the ones you want on under **Features**:
`market.publication.enabled`, `signals.publication.enabled` and `performance.publication.enabled`. Turn on `coupons.redemption.enabled` to let users redeem codes (in the
Mini App's Account screen or with `/redeem CODE` in the bot).

Payments and subscriptions stay locked (`SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED=false`). While they are
locked, the Mini App and the bot show no prices, plans, trials, payment history or `/paysupport`. The
payment code is still in the backend, switched off, and the UI returns automatically once commercial
release is authorized.

## Security design (summary)

- The pages are server-rendered HTML with no JavaScript. A strict Content-Security-Policy is applied
  (`default-src 'none'`, no inline script, `frame-ancestors 'none'`), with `noindex` and no caching.
- Sign-in uses the OAuth 2.0 authorization-code flow with PKCE and a single-use `state` value. A pending
  sign-in lasts at most 10 minutes and is bound by a cookie to the browser that started it, so a link
  started on one device cannot complete on another.
- Telegram ID tokens are verified against Telegram's published keys, along with the issuer, audience
  (the bot id), expiry and issue time. Provider tokens are used once and never stored.
- The session cookie is `__Host-`, HttpOnly, Secure and SameSite=Lax. The database stores only the
  SHA-256 of the session token. Removing a staff role ends that person's admin sessions immediately.
- Every form POST needs a per-session CSRF token and an `Origin` header that matches the site. Sign-in is
  rate limited per IP address (10 a minute); pages and changes per staff member.
- Coupon redemption takes per-user and per-coupon locks, allows one redemption per user per code, and
  counts against the maximum safely when requests run at the same time (tested with eight users racing
  for three places). At most 10 unknown codes per user per hour are accepted (guessing protection).
  The database refuses deleting a coupon, changing its code or creation record, lowering the limit below
  the redemptions made, or decreasing the redemption count.

## Not verified yet

Before production use, check the following:

- **Telegram's OpenID sign-in.** It follows Telegram's documentation, but the endpoint could not be reached
  from the build sandbox. It is verified only once you sign in for real. If it fails, use GitHub sign-in
  via `link-github`.
- **Provider terms and redistribution rights.** Binance terms remain unread and Bybit clarification remains outstanding. Migration 017 records an owner operational-risk decision for the limited Stage 13 Binance/Bybit public-kline collection and public derived-output scope. This is not provider approval or a licence; formal review remains outstanding.
- **The signal strategy (S05/VIE-008).** It has not passed qualification. Signals stay labelled SHADOW and
  SIMULATED, and nothing implies validated performance.
- **Data pipeline.** Stage 13 scanner code and migration 016 are deployed, but the production audit found zero market candles, alerts or signals because the scanner's provider gate was still closed. Migration 017 must be merged and applied before live collection begins; then verify actual ingested candles, volume events, publication and Telegram delivery.
