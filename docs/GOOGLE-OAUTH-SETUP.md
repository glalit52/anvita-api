# Google Cloud setup for Medha

Medha talks to Google for two separate jobs. Each gets its own Google Cloud project and OAuth client:

| | **Medha Sign-in** | **Medha Connectors** |
|---|---|---|
| What it does | "Continue with Google" on the sign-in page | Connect Gmail, Drive, Calendar, Sheets… in Integrations |
| Asks Google for | name and email only | access to the user's mailbox, files, calendar… |
| Google review | none needed, publish straight away | needed before broad launch (see [Going live](#7-going-live-for-any-customer)) |
| Redirect URI | `<API>/v1/auth/sso/google/callback` | `<API>/v1/oauth/callback` |
| Railway settings | `GOOGLE_LOGIN_CLIENT_ID`, `GOOGLE_LOGIN_CLIENT_SECRET` on **medha-api** | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` on **medha-api** and **medha-worker** |

The two jobs don't depend on each other. Someone who signed up with email and password can connect any
Google account in Integrations. Someone who signed in with Google can connect a different Google account.

Current addresses (change them everywhere below if you move to your own domain):

- **API** `<API>` = `https://medha-api-production-a7ee790d.up.railway.app`
- **Web** `<WEB>` = `https://medha-web-production.up.railway.app`

---

## 0. Before you start

- **Use one company Google account to own both projects.** Pick an account the company controls, such as a
  shared admin address, rather than a personal one. Later, add a second owner under **IAM & Admin → IAM**, so
  the company isn't locked out if one person leaves.
- **Create the new projects first, and delete the old ones last.** Switch Railway to the new keys and test.
  Only then delete the old projects, so sign-in and connectors keep working while you change over.
- **What happens to existing connections:** Gmail, Drive and other Google connections made with the old
  connector project stop renewing once that project is deleted. Each user clicks **Reconnect** in
  Integrations once. Accounts that sign in with Google are not affected, because Medha matches them by
  email address.

---

## 1. Project "Medha Sign-in"

1. **Create the project**
   - Go to https://console.cloud.google.com/projectcreate.
   - Name it `Medha Sign-in` and click **Create**.
   - Make sure it's selected in the project picker at the top of the console. Check this before every step below.

2. **Start the consent screen**
   - Go to https://console.cloud.google.com/auth/overview and click **Get started**.
   - App name: `Medha`.
   - User support email: your support address.
   - Audience: **External**.
   - Contact email: your email.
   - Agree to the policy and click **Create**.

3. **Branding:** https://console.cloud.google.com/auth/branding
   - Application home page: `<WEB>`
   - Privacy policy: `<WEB>/privacy`
   - Terms of service: `<WEB>/terms`
   - Authorized domains: click **Add domain** for each line, with no `https://`:

     ```
     medha-web-production.up.railway.app
     medha-api-production-a7ee790d.up.railway.app
     ```

   - App logo: **leave it empty for now.** Google won't show a logo until the brand is verified, and
     verification needs a domain you own. Add the logo when you move to your own domain.
   - Click **Save**.

4. **Data access:** https://console.cloud.google.com/auth/scopes
   - Click **Add or remove scopes** and tick only these three:
     - `openid`
     - `.../auth/userinfo.email`
     - `.../auth/userinfo.profile`
   - Click **Update**, then **Save**.

5. **Audience:** https://console.cloud.google.com/auth/audience
   - Click **Publish app**, then **Confirm**. The status should read **In production**.
   - These scopes need no review, so any Google user can now sign in.

6. **Create the OAuth client:** https://console.cloud.google.com/auth/clients
   - Click **Create client**.
   - Application type: **Web application**.
   - Name: `Medha web sign-in`.
   - Authorized JavaScript origins: leave empty.
   - Authorized redirect URIs: paste this line exactly, with no backticks or spaces:

     ```
     https://medha-api-production-a7ee790d.up.railway.app/v1/auth/sso/google/callback
     ```

   - Click **Create**, then **copy the Client ID and Client secret, or click Download JSON, before closing
     the dialog.** Google shows the secret only once. If you lose it, open the client and click **Add secret**.

You don't need to enable any APIs in this project.

---

## 2. Project "Medha Connectors"

1. **Create the project**
   - Go to https://console.cloud.google.com/projectcreate.
   - Name it `Medha Connectors` and click **Create**, then select it in the project picker.

2. **Enable the Google APIs** that Medha calls. Open each link and click **Enable**.

   | Connector | API to enable |
   |---|---|
   | Gmail | https://console.cloud.google.com/apis/library/gmail.googleapis.com |
   | Google Drive | https://console.cloud.google.com/apis/library/drive.googleapis.com |
   | Google Calendar | https://console.cloud.google.com/apis/library/calendar-json.googleapis.com |
   | Google Sheets | https://console.cloud.google.com/apis/library/sheets.googleapis.com |
   | Google Analytics (GA4), only if offered | https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com |
   | BigQuery, only if offered | https://console.cloud.google.com/apis/library/bigquery.googleapis.com |
   | Google Ads, only if offered | https://console.cloud.google.com/apis/library/googleads.googleapis.com (also needs `GOOGLE_ADS_DEVELOPER_TOKEN`) |

   Without these, a connection succeeds but every action fails with "…API has not been used in project…".

3. **Start the consent screen.** Same as step 1.2: app name `Medha`, support email, **External**, contact email.

4. **Branding.** Same values as step 1.3: home, privacy and terms links, both authorized domains, and no logo yet.

5. **Data access:** https://console.cloud.google.com/auth/scopes
   - Click **Add or remove scopes**.
   - Paste the scopes below into **Manually add scopes**, one per line.
   - Click **Add to table**, then **Update**, then **Save**.

   ```
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/gmail.readonly
   https://www.googleapis.com/auth/gmail.send
   https://www.googleapis.com/auth/drive.readonly
   https://www.googleapis.com/auth/calendar.events
   https://www.googleapis.com/auth/spreadsheets
   ```

   Only if you offer them, also add:
   - `https://www.googleapis.com/auth/analytics.readonly`
   - `https://www.googleapis.com/auth/bigquery.readonly`
   - `https://www.googleapis.com/auth/adwords`

   Every scope you add becomes part of Google's review later, so leave out what you won't use.

6. **Audience:** https://console.cloud.google.com/auth/audience
   - Leave the status at **Testing** while you set things up.
   - Under **Test users**, click **Add users** and enter **every Google account that will connect Gmail,
     Drive, etc.**, including your own. This is the step whose absence causes `Error 403: access_denied`.
     Up to 100 accounts.
   - Two things to know about Testing:
     - Connections expire after **7 days**, so users have to reconnect weekly.
     - Accounts not on the list get `access_denied`.
   - Once everything works, you can click **Publish app** before Google has reviewed it:
     - Any Google account can then connect, with no test-user list.
     - Connections stop expiring weekly.
     - Users see a "Google hasn't verified this app" screen and must click **Advanced → Go to Medha (unsafe)**.
     - Google caps it at 100 users until it's verified.

   Publishing this way is fine for a pilot. Get the app verified before a public launch (section 7).

7. **Create the OAuth client:** https://console.cloud.google.com/auth/clients
   - Click **Create client**.
   - Application type: **Web application**.
   - Name: `Medha connectors`.
   - Authorized JavaScript origins: leave empty.
   - Authorized redirect URIs: paste this line exactly, with no backticks or spaces:

     ```
     https://medha-api-production-a7ee790d.up.railway.app/v1/oauth/callback
     ```

   - Click **Create** and copy the Client ID and Client secret now, or download the JSON.

---

## 3. Give the keys to Medha

1. Put all four values in `anvita-ai-workers/.env`:

   ```
   GOOGLE_LOGIN_CLIENT_ID=<Medha Sign-in client ID>
   GOOGLE_LOGIN_CLIENT_SECRET=<Medha Sign-in client secret>
   GOOGLE_CLIENT_ID=<Medha Connectors client ID>
   GOOGLE_CLIENT_SECRET=<Medha Connectors client secret>
   ```

2. Set them on Railway:
   - In the dashboard, open **medha-api → Variables** and set all four.
   - Or from the terminal:

   ```
   railway variable set GOOGLE_LOGIN_CLIENT_ID=… GOOGLE_LOGIN_CLIENT_SECRET=… \
     GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… --service medha-api --environment production
   ```

3. Check **medha-worker → Variables**:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` must show the new connector values. They are references to
     medha-api, so they normally follow automatically. If they still show the old values, set them there too.
   - The worker must **not** have the `GOOGLE_LOGIN_…` keys.

Railway restarts both services when the settings change. No code deploy is needed.

---

## 4. Test it

1. **Sign-in:** open `<WEB>/login` in a private window and click **Continue with Google**.
   - Google's screen should say *Medha* and ask only for your name and email.
   - In the medha-api logs, the `anvita backend started` line should show `signIn={"google":"login",…}`.
2. **Connector:**
   - Sign in to Medha any way you like (email and password is fine).
   - Go to **Integrations → Gmail → Connect** and pick a Google account that is on the **Test users** list.
   - Approve the access screen. Gmail should show **Connected**.
3. **Action:** click **Test** on the Gmail card, or ask Medha in chat to "list my 3 latest emails".

---

## 5. Troubleshooting

| What you see | Cause and fix |
|---|---|
| "Invalid redirect: Must use either http or https as the scheme" | Backticks or a space were pasted with the address. The field must start with `https://` and contain nothing else. |
| `Error 403: access_denied` when connecting | The connector project is in **Testing** and that Google account isn't a test user. Add it under **Audience → Test users**, or publish the app (step 2.6). |
| `Error 400: redirect_uri_mismatch` | The redirect URI in the client doesn't exactly match. Sign-in uses `…/v1/auth/sso/google/callback`; connectors use `…/v1/oauth/callback`. Check for `https`, a trailing slash, and that you edited the right project. |
| `Error 401: invalid_client` / `deleted_client` | Railway still has keys from a deleted or different project. Copy the ID and secret again from the new client. |
| "Gmail API has not been used in project … or it is disabled" | Enable that API in the **connector** project (step 2.2), wait a minute, then click **Test again**. |
| "Google hasn't verified this app" | Expected for the connector project before review. Click **Advanced → Go to Medha (unsafe)**. It should never appear for sign-in; if it does, the sign-in project has extra scopes. Remove them (step 1.4). |
| Gmail worked, then failed a week later | The connector project is in **Testing**, where connections expire after 7 days. Reconnect, or publish the app (step 2.6). |
| "Continue with Google" button missing | `GOOGLE_LOGIN_CLIENT_ID`/`SECRET` (or the connector pair) aren't set on **medha-api**. |
| "Access blocked: … can only be used within its organization" (`org_internal`) | The audience was set to **Internal**. Change it to **External** on the Audience page. |

---

## 6. Deleting the old projects

Do this only after section 4 passes with the new keys.

1. Open https://console.cloud.google.com/cloud-resource-manager.
2. Select the old project and click **Delete**. Google keeps it for 30 days, so it can be restored if needed.
3. In Medha, reconnect each Google connection that shows **Expired** or **Error** in Integrations.

---

## 7. Going live for any customer

1. **Move Medha to a domain you own**, for example `medha.anvita.ai` for the web app and `api.medha.anvita.ai`
   for the API. Google only verifies domains whose ownership you can prove, which rules out `*.up.railway.app`.
   - Set the new addresses on Railway: `PUBLIC_URL`, `WEB_URL`, `CORS_ORIGINS`, `MEDHA_SITE_URL`.
2. **Verify the domain** in Google Search Console (https://search.google.com/search-console), using the same
   Google account that owns the projects.
3. **Update both projects:**
   - Branding: new links, your domain under authorized domains, and the logo
     (`anvita-ai-workers-frontend/apps/web/public/icon-512.png`).
   - Clients: the new redirect URIs.
4. **Sign-in project:** submit brand verification. This usually takes a few days and has no security assessment.
5. **Connector project:** on **Verification Center**, submit for review. Google asks for:
   - a short demo video showing how Medha uses each scope
   - a justification for each scope
   - for the **restricted** scopes (`gmail.readonly`, `drive.readonly`), a yearly paid CASA security
     assessment by an approved lab.

   The **sensitive** scopes (`gmail.send`, `calendar.events`, `spreadsheets`) need the review but no assessment.
   To shrink the review, use only the scopes the product needs.
