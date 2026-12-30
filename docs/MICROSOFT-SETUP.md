# Microsoft setup for Medha

Medha uses Microsoft for three separate jobs. Each needs its own app in Microsoft Entra:

| | **Medha Sign-in** | **Medha Connectors** | **Teams bot** (optional) |
|---|---|---|---|
| What it does | "Continue with Microsoft" on the sign-in page | Connect Outlook 365 and Microsoft Teams in Integrations | Chat with Medha inside Teams, and approve requests there |
| Who creates it | You, once | You, once | Each customer, in their own Azure account |
| Asks Microsoft for | name and email only | the user's mail, calendar and Teams channels | nothing from the user |
| Redirect URI | `<API>/v1/auth/sso/microsoft/callback` | `<API>/v1/oauth/callback` | none; it uses a messaging endpoint |
| Where the keys go | `MICROSOFT_LOGIN_CLIENT_ID`, `MICROSOFT_LOGIN_CLIENT_SECRET`, `MICROSOFT_LOGIN_TENANT` on **medha-api** | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` on **medha-api** and **medha-worker** | Medha → **Settings → Channels → Microsoft Teams** |

The jobs don't depend on each other. Someone who signed up with email and password can connect any
Microsoft account in Integrations. Someone who signed in with Microsoft can connect a different one.

Current addresses (change them everywhere below if you move to your own domain):

- **API** `<API>` = `https://medha-api-production-a7ee790d.up.railway.app`
- **Web** `<WEB>` = `https://medha-web-production.up.railway.app`

---

## 0. Before you start

- **Where:** everything is in the Microsoft Entra admin center, https://entra.microsoft.com.
  - Sign in with a company Microsoft 365 work account, not a personal outlook.com account.
  - The account needs at least the **Application Developer** role. A Global Administrator works too.
  - The apps live in your company's directory (tenant). People from any company, and personal Microsoft
    accounts, can still use them.
- **Add a second owner** to each app later, under **Owners**, so the company isn't locked out if one
  person leaves.
- **Secrets expire.** Entra client secrets last at most 24 months. Put the expiry date in your calendar.
  Section 6 explains how to replace one without downtime.
- **Copying values:** when you paste an address into Entra, paste only the line itself, with no backticks
  or spaces. Every address below is on a line of its own for this reason.

---

## 1. App "Medha Sign-in"

1. **Register the app**
   - Go to https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade and click
     **New registration**.
   - Name: `Medha`. This is the name people see on Microsoft's sign-in screen.
   - Supported account types: **Accounts in any organizational directory (Any Microsoft Entra ID tenant -
     Multitenant) and personal Microsoft accounts (e.g. Skype, Xbox)**.
   - Redirect URI: choose platform **Web** (not "Single-page application") and paste:

     ```
     https://medha-api-production-a7ee790d.up.railway.app/v1/auth/sso/microsoft/callback
     ```

   - Click **Register**.

2. **Copy the client ID**
   - On the app's **Overview** page, copy **Application (client) ID**. This is `MICROSOFT_LOGIN_CLIENT_ID`.

3. **Create the secret**
   - Open **Certificates & secrets → Client secrets → New client secret**.
   - Description: `Medha production`. Expires: **24 months**.
   - Click **Add**, then copy the **Value** column straight away. It is shown only once.
   - Don't copy the **Secret ID** column; that is a different value. The Value is `MICROSOFT_LOGIN_CLIENT_SECRET`.

4. **Permissions**
   - Open **API permissions**. `User.Read` is already there; leave it.
   - Click **Add a permission → Microsoft Graph → Delegated permissions**, tick `openid`, `email` and
     `profile`, and click **Add permissions**.
   - Don't click "Grant admin consent". None of these need it.

5. **Token claims.** This lets Medha trust work email addresses, so add it before going live.
   - Open **Token configuration → Add optional claim**, choose token type **ID**, tick `email` and
     `xms_edov`, and click **Add**.
   - If Microsoft asks to turn on the Microsoft Graph email permission, tick it.
   - **Why it matters:** any company's Microsoft admin can type any address into one of their own users'
     email fields. `xms_edov` tells Medha the company has proven it owns that email domain.
   - **What Medha does without it:** a work account can still create a new Medha account, which Medha's own
     emailed link then confirms. It can't open an account that already exists with that email, and the
     person sees "Microsoft didn't confirm that you own this email address".
   - **Personal accounts** (outlook.com, hotmail.com, live.com) are always trusted.

6. **Branding:** open **Branding & properties**.
   - Home page URL: `<WEB>`
   - Terms of service URL: `<WEB>/terms`
   - Privacy statement URL: `<WEB>/privacy`
   - Logo: `anvita-ai-workers-frontend/apps/web/public/icon-512.png`, scaled to 215×215 px if the upload
     asks for it.
   - Click **Save**.

**Done.** Keep the client ID and secret for section 3.

---

## 2. App "Medha Connectors"

1. **Register the app**
   - Open **App registrations → New registration** again.
   - Name: `Medha Connectors`. Users see this name when they connect Outlook or Teams.
   - Supported account types: the same option as in step 1.1, including personal Microsoft accounts.
   - Redirect URI: platform **Web**, then paste:

     ```
     https://medha-api-production-a7ee790d.up.railway.app/v1/oauth/callback
     ```

   - Click **Register**.

2. **Copy the client ID:** this is `MICROSOFT_CLIENT_ID`.

3. **Create the secret:** as in step 1.3. The **Value** is `MICROSOFT_CLIENT_SECRET`.

4. **Permissions.** Medha asks for these when someone connects. Listing them here lets an organization's
   admin approve them all at once.
   - Open **API permissions → Add a permission → Microsoft Graph → Delegated permissions**.
   - Tick every permission below, then click **Add permissions**.

   | Permission | Used by | Why |
   |---|---|---|
   | `offline_access` | both | Keeps the connection working without signing in again |
   | `User.Read` | both | Shows who connected |
   | `Mail.Read` | Outlook | Search and read mail |
   | `Mail.Send` | Outlook | Send mail |
   | `Calendars.Read` | Outlook | List upcoming events |
   | `ChannelMessage.Send` | Teams | Post in channels |
   | `Team.ReadBasic.All` | Teams | List the user's teams |
   | `Channel.ReadBasic.All` | Teams | List channels |

   - None of these needs admin consent by default.
   - Some organizations block their users from approving apps. Their users see "Need admin approval",
     and section 5 explains what their admin does.

5. **Branding:** same as step 1.6.

**What works with which account:**
- **Outlook** works with work accounts and personal outlook.com accounts.
- **Teams** needs a work or school account with Microsoft Teams. Personal accounts can't connect it.

---

## 3. Give the keys to Medha

1. Put the values in `anvita-ai-workers/.env`:

   ```
   MICROSOFT_LOGIN_CLIENT_ID=<Medha Sign-in client ID>
   MICROSOFT_LOGIN_CLIENT_SECRET=<Medha Sign-in secret value>
   MICROSOFT_LOGIN_TENANT=common
   MICROSOFT_CLIENT_ID=<Medha Connectors client ID>
   MICROSOFT_CLIENT_SECRET=<Medha Connectors secret value>
   MICROSOFT_TENANT=common
   ```

   About the tenant settings:
   - `common` lets every company and personal accounts in. Keep it unless you have a reason to change it.
   - To limit **sign-in** to one company, put that company's **Directory (tenant) ID** in
     `MICROSOFT_LOGIN_TENANT`. Medha then refuses Microsoft accounts from anywhere else.
   - If you registered an app as **single tenant** ("this organizational directory only"), its tenant
     setting must be your tenant ID. With `common` it fails with `AADSTS50194`.

2. Set them on **medha-api**, in the dashboard under **medha-api → Variables**, or from the terminal:

   ```
   railway variable set MICROSOFT_LOGIN_CLIENT_ID=… MICROSOFT_LOGIN_CLIENT_SECRET=… MICROSOFT_LOGIN_TENANT=common \
     MICROSOFT_CLIENT_ID=… MICROSOFT_CLIENT_SECRET=… MICROSOFT_TENANT=common \
     --service medha-api --environment production
   ```

3. **The worker.** medha-worker renews Outlook and Teams access during runs, so it needs the three
   connector settings, and only those.
   - `./deploy.sh --backend` adds them to the worker automatically, as references to medha-api.
   - To do it by hand, set these on **medha-worker**:

     ```
     MICROSOFT_CLIENT_ID=${{medha-api.MICROSOFT_CLIENT_ID}}
     MICROSOFT_CLIENT_SECRET=${{medha-api.MICROSOFT_CLIENT_SECRET}}
     MICROSOFT_TENANT=${{medha-api.MICROSOFT_TENANT}}
     ```

   - The worker must **not** have the `MICROSOFT_LOGIN_…` settings.

Railway restarts the services when settings change.

---

## 4. Test it

1. **Settings are loaded:**
   - Open `<API>/v1/auth/sso/providers`. It should show `"microsoft":true`.
   - In the medha-api deploy logs, the `anvita backend started` line should show `"microsoft":"login"` under
     `signIn` and `MICROSOFT` under `oauthClients`.
   - The medha-worker line should list `MICROSOFT` under `oauthClients` too.
2. **Sign-in:**
   - In a private window, open `<WEB>/login` and click **Continue with Microsoft**.
   - Microsoft's screen should say *Medha* and ask only to sign you in and read your profile.
   - New accounts then get Medha's confirmation email, unless email verification is turned off.
3. **Outlook:**
   - Sign in to Medha any way you like.
   - Go to **Integrations → Outlook 365 → Connect**, choose an account and approve.
   - Click **Test**. It should say "Connected as <your address>".
4. **Teams:**
   - Do the same with **Microsoft Teams**, using a work account.
   - **Test** should say "Member of N teams".
5. **Actions:** in chat, ask Medha to:
   - "find my latest email from <someone> and summarise it" (searches, then reads the email)
   - "what's on my Outlook calendar this week?"
   - "post 'test' in <Team> / General on Teams"

---

## 5. Troubleshooting

| What you see | Cause and fix |
|---|---|
| "Continue with Microsoft" button missing | Neither the sign-in keys nor the connector keys are set on **medha-api**. |
| `AADSTS50011`: redirect URI doesn't match | The address in the app doesn't exactly match. Sign-in uses `…/v1/auth/sso/microsoft/callback`; connectors use `…/v1/oauth/callback`. Check the platform is **Web**, check for a trailing slash, and check you edited the right app. |
| `AADSTS7000215`: invalid client secret | You copied the **Secret ID** instead of the **Value**, or the secret expired. Make a new secret (step 1.3 or 2.3) and update Railway. |
| `AADSTS700016`: application not found in the directory | The client ID on Railway is wrong, or belongs to the other app. |
| `AADSTS50194`: application isn't configured as multi-tenant | The app was registered as single tenant. Change **Authentication → Supported account types**, or set its tenant setting to your tenant ID (section 3). |
| "The client does not exist or is not enabled for consumers" | The app doesn't allow personal accounts. Choose the account type that includes personal Microsoft accounts. |
| "Need admin approval" (`AADSTS65001` / `AADSTS90094`) | That organization doesn't let users approve apps. Their admin opens https://entra.microsoft.com → **Enterprise applications**, finds *Medha* or *Medha Connectors* (it appears after the first sign-in attempt), opens **Permissions** and clicks **Grant admin consent**. |
| "Unverified" under the app name, or blocked for other companies | Your company isn't a verified publisher yet. Many organizations only let users approve apps from verified publishers. See section 7. |
| Medha: "Microsoft didn't confirm that you own this email address" | The person's company hasn't proven it owns the email domain, or the `xms_edov` claim is missing (step 1.5). They can sign in with their Medha password instead. |
| Medha: "Your Microsoft account didn't share an email address" | The work account has no email in Entra. Their admin sets the **Email** field on the user. |
| Medha: "This Microsoft account belongs to an organization that can't sign in here" | `MICROSOFT_LOGIN_TENANT` is set to one tenant ID, and this account is from another. |
| "Microsoft Teams needs a work or school account", or "Member of 0 teams" | A personal account was used, or the account has no Teams licence. Use a work account with Teams. |
| "This Microsoft account has no Exchange Online mailbox" | The work account has no Microsoft 365 mailbox (no Exchange licence, or the mailbox is on-premises). Connect an account that has one. |
| Outlook worked, then said access expired | The person changed their password, an admin revoked access, or the secret was replaced or expired. They click **Reconnect** in Integrations. |
| "the server's … sign-in setup is incomplete" during a run | medha-worker is missing the `MICROSOFT_CLIENT_*` settings (section 3, step 3). |

---

## 6. Replacing a secret before it expires

1. In the app, open **Certificates & secrets** and create a **new** secret. Keep the old one for now.
2. Put the new **Value** on Railway: `MICROSOFT_LOGIN_CLIENT_SECRET` for sign-in, or
   `MICROSOFT_CLIENT_SECRET` for connectors, on medha-api. The worker follows through its reference.
3. Once sign-in and an Outlook **Test** work, delete the old secret.

Existing Outlook and Teams connections keep working through the change.

---

## 7. Going live for any company

1. **Move Medha to a domain you own**, for example `medha.anvita.ai` and `api.medha.anvita.ai`.
   - Update both apps' redirect URIs.
   - Update their branding links.
   - Set `PUBLIC_URL`, `WEB_URL`, `CORS_ORIGINS` and `MEDHA_SITE_URL` on Railway.
2. **Set the publisher domain:** in each app open **Branding & properties → Publisher domain** and verify
   your domain. Microsoft gives you a small file to serve.
3. **Become a verified publisher.** This removes "unverified" from the consent screen and lets users in
   organizations that only allow verified publishers approve Medha themselves.
   - Join the Microsoft AI Cloud Partner Program (free) at https://partner.microsoft.com to get a Partner ID.
   - In each app, open **Branding & properties → Publisher verification** and add the Partner ID.
   - The Partner Program account and the publisher domain must use the same company domain.
4. **Large customers** often want to pre-approve Medha for everyone. Send their admin this link, with your
   connector client ID filled in:

   ```
   https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=<MICROSOFT_CLIENT_ID>&scope=https://graph.microsoft.com/.default&redirect_uri=https://medha-api-production-a7ee790d.up.railway.app/v1/oauth/callback
   ```

   - After they approve, Medha shows a page saying it is approved for their organization.
   - Their users then connect without seeing a consent screen.

Microsoft has no paid security review like Google's for these permissions.

---

## 8. Teams bot (optional, set up by each customer)

This puts Medha inside Microsoft Teams, so people can chat with a Worker and approve requests from a card.
Each customer creates the bot in their own Azure account. Nothing goes on Railway.

1. **Start in Medha:** a workspace admin opens **Settings → Channels → Microsoft Teams**. Medha shows a
   **Messaging endpoint**, like `<API>/hooks/teams/<key>`.
2. **Create the bot:** in the Azure portal (https://portal.azure.com), choose **Create a resource → Azure Bot**.
   - Pricing: **Free (F0)** is enough.
   - Type of app: **Single Tenant**.
   - Creation type: **Create new Microsoft App ID**.
3. **Point the bot at Medha:** open the bot's **Configuration** page.
   - Paste the messaging endpoint from step 1.
   - Copy **Microsoft App ID** and **App Tenant ID**.
   - Click **Manage Password → New client secret** and copy its **Value**.
4. **Turn on Teams:** open **Channels**, add **Microsoft Teams** and accept the terms.
5. **Back in Medha:** paste the Microsoft App ID, the client secret and the tenant ID, then save.
   - Always fill in the tenant ID for a single-tenant bot. Without it, Medha can't reply.
6. **Add the bot to Teams**
   - Go to https://dev.teams.microsoft.com → **Apps → New app**.
   - Under **App features → Bot**, choose the bot's App ID and the scopes **Personal** and **Team**.
   - Publish it to the organization, or download the package and upload it in Teams under
     **Apps → Manage your apps → Upload an app**.
