# Okta setup for Medha

Medha works with Okta in three separate ways. Each customer sets them up in **their own Okta**, for
**their own Medha workspace**. Nothing goes in Medha's server settings (`.env` or Railway), and
Sensegrass doesn't need an Okta account of its own except for testing.

| | **1. SAML single sign-on** | **2. SCIM provisioning** (optional) | **3. Okta connector** (optional) |
|---|---|---|---|
| What it does | Staff sign in to Medha with their company Okta login | Okta adds, updates and removes Medha members, and sets their role | Medha's AI workers look up Okta users, send password resets and add people to groups |
| Set up in Okta | A SAML 2.0 app | The same app, with SCIM turned on | An API token |
| Set up in Medha | **Settings → Security → SAML single sign-on** | **Settings → Security → SCIM provisioning** | **Integrations → Okta → Connect** |
| Medha plan | Business or Enterprise | Business or Enterprise | Any plan |
| Okta licence | Included in Okta's SSO | Okta **Lifecycle Management** (usually a paid add-on) | Included |

Section 1 is the usual starting point. Sections 2 and 3 don't depend on each other.

**Who does it:** someone with **Owner** or **Admin** role in the Medha workspace, together with an
Okta administrator (**Super Administrator**, or **Application Administrator** for sections 1–2).

**To test it yourself,** sign up for a free Okta developer account (the *Integrator Free Plan*) at
https://developer.okta.com/signup. It includes SAML apps and SCIM provisioning.

**Copying values:** paste only the value itself, with no backticks or spaces. Medha shows each
address with a copy button; use it.

Medha's address in the examples below (yours changes if Medha moves to its own domain):

- **API** `<API>` = `https://medha-api-production-a7ee790d.up.railway.app`
- **Workspace ID** `<WS>` = your workspace's ID, for example `ws_y4xa2bezamyy7xzsmtp7`. You don't
  need to look it up: Medha shows the full addresses with it filled in.

---

## 1. SAML single sign-on

### 1.1 Copy Medha's two addresses

1. In Medha, open **Settings → Security**. Find **SAML single sign-on**.
   - If saving later says *"SAML single sign-on is available on the Business plan"*, upgrade the
     workspace in **Settings → Billing** first.
2. Under **"1. In your identity provider, create a SAML app with these values"**, keep these two
   values handy:

| Medha label | Looks like | Goes into Okta's field |
|---|---|---|
| **ACS (reply) URL** | `<API>/v1/auth/saml/<WS>/acs` | **Single sign-on URL** |
| **Entity ID (audience)** | `<API>/v1/auth/saml/<WS>/metadata` | **Audience URI (SP Entity ID)** |

### 1.2 Create the app in Okta

1. Okta Admin Console → **Applications → Applications → Create App Integration**.
2. Choose **SAML 2.0** → **Next**.
3. **General Settings:**
   - **App name:** `Medha`
   - **App logo:** optional. You can use `https://medha-web-production.up.railway.app/icon-512.png`
     (download it and upload the file).
   - → **Next**.
4. **Configure SAML → General:**

| Okta field | Value |
|---|---|
| Single sign-on URL | Medha's **ACS (reply) URL** |
| Use this for Recipient URL and Destination URL | **ticked** |
| Audience URI (SP Entity ID) | Medha's **Entity ID (audience)** |
| Default RelayState | leave empty |
| Name ID format | **EmailAddress** |
| Application username | **Email** |
| Update application username on | **Create and update** |

5. Click **Show Advanced Settings** and check these (Okta's defaults are already right):

| Okta field | Value |
|---|---|
| Response | **Signed** |
| Assertion Signature | **Signed** (Medha refuses unsigned assertions) |
| Signature Algorithm | **RSA-SHA256** |
| Assertion Encryption | **Unencrypted** |

6. **Attribute Statements:** add these three. Name format **Unspecified** for all.

| Name | Value |
|---|---|
| `email` | `user.email` |
| `firstName` | `user.firstName` |
| `lastName` | `user.lastName` |

   Medha reads the person's name from `displayName`, or from `firstName` + `lastName`. Without them,
   it uses the part of the email before the `@`.

7. → **Next**. On **Feedback**, choose **This is an internal app that we have created** → **Finish**.

### 1.3 Give people access in Okta

Okta only lets people sign in to apps they are assigned to.

1. In the new app, open the **Assignments** tab → **Assign** → **Assign to Groups** (or **Assign to
   People**).
2. Assign the group of staff who should use Medha, for example `Everyone` or a `Medha users` group.

### 1.4 Give Okta's details to Medha

1. In the Okta app, open the **Sign On** tab. Under **SAML 2.0 → Metadata details**, copy the
   **Metadata URL**. It looks like `https://<company>.okta.com/app/exk…/sso/saml/metadata`.
2. In Medha, under **"2. Paste the IdP's metadata, or fill the fields"**, paste it and click **Read**.
   Medha fills in:
   - **IdP sign-on URL**, for example `https://<company>.okta.com/app/<company>_medha_1/exk…/sso/saml`
   - **IdP entity ID (issuer)**, for example `http://www.okta.com/exk…`
   - **IdP signing certificate**
   
   If **Read** can't reach the URL, open it in a browser, copy the whole XML and paste that instead.
3. Fill in the rest:

| Medha field | What to enter |
|---|---|
| **Email domains** | Your company's email domains, separated by commas, for example `company.com, company.in`. Okta can only sign in addresses at these domains. Public ones like `gmail.com` are refused. You prove each one in the next step. |
| **Role for new people** | The role a person gets when Medha creates their account: Admin, Builder, **Member** (default) or Viewer. |
| **Create accounts on first sign-in** | **On** (default): anyone Okta lets in gets a Medha account the first time. **Off**: only people you invited in Medha, or that SCIM created, can sign in. |

4. Click **Save & turn on**.

### 1.5 Prove you own each email domain

Medha only trusts a domain your company has proven it owns, with a DNS record. Until a domain is
verified:

- the sign-in page doesn't offer **Continue with SSO** for it;
- **Require SSO** can't be turned on for it;
- people who already have a Medha account at that domain can't sign in through Okta unless they're
  already members of your workspace, and new people may have to confirm their email first.

This stops another Medha workspace from claiming your company's domain.

1. In Medha, under the domains, each one shows **Not verified** with two values to copy:
   - **TXT record name (host):** `_medha-verification.company.com`
   - **TXT record value:** `medha-verification=…`, the same value for all of your workspace's domains
2. At your DNS provider (GoDaddy, Cloudflare, Route 53, Google Domains and so on), add a **TXT**
   record with that name and value. Some providers want only the part before your domain in the
   name field, `_medha-verification`. If your provider can't add that name, a TXT record with the
   same value on the domain itself (`@`) works too.
3. Back in Medha, click **Verify** next to the domain. It changes to **Verified**.

DNS changes usually show within minutes, but can take up to 48 hours. Leave the record in place.

If another Medha workspace verified the domain earlier, verifying it in yours moves it to yours
(your DNS now shows your value), and that workspace's **Require SSO** for it switches off.

### 1.6 Test it

1. In Medha, click **Test sign-in**. A new tab goes to Okta and back into Medha.
2. Also try both ways people will really sign in:
   - **From Medha:** open Medha's sign-in page in a private window, type a work email at one of your
     domains, and click **Continue with SSO**.
   - **From Okta:** click the **Medha** tile on the Okta dashboard. You land on Medha's Home page.
3. In Medha, **Settings → Audit log** shows each sign-in as `auth.saml_login`.

### 1.7 Require SSO (optional)

Once sign-in works for everyone, turn on **Require SSO** in Medha. People with your verified email
domains then can't sign in with a Medha password; Medha sends them to Okta instead. This needs SAML
on and at least one verified domain.

Keep at least one workspace **Owner** who can still sign in if Okta has a problem. Turning off
**Require SSO** in Medha lets passwords work again straight away.

### 1.8 When Okta's certificate changes

Okta's SAML signing certificate lasts several years. To replace it without downtime:

1. In Okta, **Sign On** tab → **SAML Signing Certificates** → **Generate new certificate**. Don't
   activate it yet.
2. Download the new certificate. In Medha, paste **both** certificates (the old one and the new one,
   one after the other) into **IdP signing certificate** and click **Save**. Medha accepts either.
3. In Okta, **Actions → Activate** the new certificate.
4. Later, paste only the new certificate in Medha and **Save**.

Medha refuses a certificate that has already expired.

---

## 2. SCIM provisioning (optional)

With SCIM, Okta keeps Medha's member list in step with Okta:

- **Assign someone** to the Medha app in Okta → they appear in Medha's **Members** list with the
  **Role for new people**. They can sign in through Okta straight away; Medha doesn't email them an
  invite.
- **Change their name or email** in Okta → Medha updates it.
- **Unassign or deactivate them** in Okta → Medha suspends them immediately. If Medha was their only
  workspace, their open sessions are ended too.
- **Push a group** named after a role → everyone in it gets that role (section 2.4).

Workspace **Owners** are never changed or removed through SCIM. Manage them in Medha.

Do section 1 first: SCIM uses the same Okta app, and people created by SCIM sign in through it.

### 2.1 Get Medha's SCIM token

1. In Medha, **Settings → Security → SCIM provisioning**. Copy the **SCIM base URL**:
   ```
   https://medha-api-production-a7ee790d.up.railway.app/v1/scim/v2
   ```
2. Click **Generate token** and copy it now. It starts with `scim_` and **won't be shown again**.

### 2.2 Turn on SCIM in the Okta app

1. Okta Admin Console → **Applications → Applications → Medha**.
2. **General** tab → **App Settings** → **Edit** → **Provisioning:** choose **SCIM** → **Save**.
   A **Provisioning** tab appears.
3. **Provisioning** tab → **Integration** → **Edit**:

| Okta field | Value |
|---|---|
| SCIM connector base URL | Medha's **SCIM base URL** |
| Unique identifier field for users | `userName` |
| Supported provisioning actions | tick **Import New Users and Profile Updates**, **Push New Users**, **Push Profile Updates** and **Push Groups** |
| Authentication Mode | **HTTP Header** |
| Authorization → Bearer | the `scim_…` token from Medha |

4. Click **Test Connector Configuration**. Okta should show a green tick for creating, updating and
   deactivating users. Then **Save**.

### 2.3 Choose what Okta sends

1. **Provisioning** tab → **To App** → **Edit**. Turn on:
   - **Create Users**
   - **Update User Attributes**
   - **Deactivate Users**
   
   Leave **Sync Password** off. Medha doesn't take passwords from Okta; people sign in through Okta.
2. **Save**.
3. People already assigned in section 1.3 aren't sent automatically. To send them, open
   **Assignments** and click **Provision User** if Okta offers it, or unassign and reassign the
   group.

To bring existing Medha members into Okta's view, use **Import** → **Import Now**. Okta matches
them by email.

### 2.4 Set roles with groups (optional)

Medha has four roles that Okta can set: **Admin**, **Builder**, **Member** and **Viewer**. Medha
treats a pushed group as a role when its name contains one of those words.

1. In Okta, create groups such as `Medha Admins`, `Medha Builders` and `Medha Viewers`, and put
   people in them. Everyone in them must also be assigned to the Medha app.
2. In the app's **Push Groups** tab → **+ Push Groups** → **Find groups by name**, pick each group
   and **Save**.

Then:

- Adding someone to `Medha Admins` in Okta makes them an Admin in Medha.
- Removing them sets them back to the **Role for new people**.
- Put each person in one role group only. If someone is in two, the last change Okta sends wins.
- A group name without a role word is refused with *"Group names must include a role: admin,
  builder, member or viewer"*.
- In Okta, the linked groups show up under Medha's names (`Anvita Admins` and so on). That's
  expected.

### 2.5 Test it

1. Assign a test person to the Medha app in Okta. Within a minute they appear in Medha's
   **Settings → Members** as invited. After their first Okta sign-in they show as active.
2. Unassign them. They show as suspended and can't sign in.
3. **Settings → Audit log** lists each change by **SCIM**: `scim.user_provisioned`,
   `scim.user_updated`, `scim.user_deprovisioned`, `scim.role_changed`.

### 2.6 Replacing the token

In Medha, **Rotate token** makes a new one and stops the old one immediately. Paste the new token in
Okta (**Provisioning → Integration → Edit**) straight away. **Turn off** (Revoke token) disconnects
Okta entirely.

---

## 3. Okta connector for AI workers (optional)

This lets Medha's AI workers, such as an IT helpdesk worker, do these jobs in Okta:

| What the worker can do | Medha tool | Okta permission it needs |
|---|---|---|
| Look up users by name or email | `okta_users_search` | read users |
| Send a password reset (Okta emails the person a link) | `okta_reset_password` | reset passwords |
| Add a person to a group, for example to give app access | `okta_group_add` | manage group membership |

It can't create, deactivate or delete Okta users. When a worker adds someone to a group, it uses the
exact group name and refuses near matches, so access never goes to the wrong group.

This is separate from sections 1–2: it's an Okta login for Medha's workers, not for people signing
in.

### 3.1 Make a dedicated admin user for Medha

An Okta API token has exactly the permissions of the admin who creates it, so don't create it as a
Super Administrator.

1. In Okta, create a user such as `medha-bot@company.com`. Give it a strong password and MFA.
2. **Security → Administrators → Add administrator**, pick that user and give it only the roles the
   workers need:
   - **Read-only Administrator**, if workers only look people up.
   - **Help Desk Administrator**, to send password resets.
   - **Group Membership Administrator**, to add people to groups. Limit it to the groups Medha
     should manage.

### 3.2 Create the token

1. Sign in to the Okta Admin Console **as that user**.
2. **Security → API → Tokens → Create token**. Name it `Medha`.
3. Copy the token value. Okta shows it only once.

Okta API tokens stop working if they're unused for 30 days, or when the user who created them is
deactivated.

### 3.3 Connect it in Medha

1. In Medha, **Integrations → Okta → Connect**.
2. **Okta domain:** your Okta address, for example `company.okta.com`. Medha ignores `https://` if
   you include it.
3. **API token:** paste the token.
4. Click **Verify & connect**. Later, the **Test** button on the connection checks it again.
5. In chat, ask Medha, for example: *"Look up Priya in Okta"*.

---

## 4. Troubleshooting

**Saving the SAML settings in Medha**

| Message | Fix |
|---|---|
| *SAML single sign-on is available on the Business plan* | Upgrade in **Settings → Billing**. The same applies to SCIM. |
| *Add the IdP sign-on URL and certificate before enabling SSO* | Paste Okta's Metadata URL and click **Read** (section 1.4). |
| *The IdP certificate isn't a valid X.509 certificate* | Paste the whole certificate, including the `BEGIN` and `END` lines, or use **Read**. |
| *The IdP certificate expired on …* | Generate a new certificate in Okta (section 1.8). |
| *… is a public email domain and can't be routed to your IdP* | Remove `gmail.com`, `outlook.com` and the like. |
| Badge **Not verified**, with "Another Medha workspace has verified this domain" | Another workspace proved that domain earlier, so its people still sign in there. Add your TXT record (section 1.5) and click **Verify**: the domain moves to your workspace and the other one loses it. |
| *No matching TXT record yet* | The record isn't visible yet, or its name or value differs. Check both against Medha's copy buttons, wait a few minutes and click **Verify** again. |
| *Add … to the email domains and save first* | Type the domain under **Email domains** and click **Save** before verifying. |
| *Requiring SSO needs SSO turned on and at least one verified domain* | Turn SAML on and verify a domain (section 1.5) before **Require SSO**. |

**Signing in**

| What you see | Fix |
|---|---|
| Okta: *"User is not assigned to the client application"* | Assign the person or their group in the app's **Assignments** tab (section 1.3). |
| Okta: *"404"* or *"Sorry, you can't access Medha"* | The app is inactive, or you're signed in to a different Okta org. |
| Medha: *SAML sign-in failed: Invalid signature* | The certificate in Medha doesn't match Okta's active one. Click **Read** with the Metadata URL again and **Save**. |
| Medha: *SAML sign-in failed* mentioning audience or destination | Okta's **Audience URI** or **Single sign-on URL** doesn't match Medha's values exactly (section 1.1). |
| Medha: *The identity provider didn't send an email address* | Set **Name ID format** to EmailAddress and add the `email` attribute (section 1.2). |
| Medha: *… isn't in a domain this workspace accepts* | The person's Okta email isn't in Medha's **Email domains**. Add the domain, or fix their email in Okta. |
| Medha: *You haven't been given access to this workspace yet* | **Create accounts on first sign-in** is off. Invite the person in Medha, or provision them with SCIM. |
| Medha: *This account isn't a member of the workspace* | The person already has a Medha account and their domain isn't verified. Verify it (section 1.5), or invite them. |
| Medha: *Your access to this workspace was removed by your administrator* | SCIM suspended the person (they show as **Suspended** in **Settings → Members**). Assign them to the Medha app in Okta again. |
| Medha: *This sign-in response was already used* | The browser resent an old sign-in, for example after pressing Back. Start again from Okta or Medha. |
| Medha: *Single sign-on isn't enabled for this workspace* | Click **Save & turn on** in Medha. |
| Medha asks the person to confirm their email | Their domain isn't verified. Verify it (section 1.5) so Medha trusts Okta for it. |

**SCIM**

| What you see | Fix |
|---|---|
| Okta: *Authentication failed* / Medha: *Invalid SCIM token* | The token was rotated or revoked. Generate a new one in Medha and paste it in Okta. |
| Okta: *… already exists* (409) | That email is already a Medha member. Use **Import** in Okta to match them. |
| Okta: *Workspace owners can't be deprovisioned through SCIM* | Expected. Change the owner in Medha first. |
| Okta: *Group names must include a role* | Rename the Okta group to include admin, builder, member or viewer (section 2.4). |
| Okta: *Unsupported filter* | Set **Unique identifier field for users** to `userName` (section 2.2). |

**Okta connector**

| What you see | Fix |
|---|---|
| 401 / *Invalid token provided* | The token expired (30 days unused) or its user was deactivated. Make a new one (section 3.2). |
| 403 / *You do not have permission* | The token's user lacks the role for that job (section 3.1). |
| *Okta group "…" not found — did you mean …?* | Ask again with the exact group name. |
| *Not found* for a user | Use the person's Okta login (usually their email) or Okta user ID. |

---

## 5. Turning it off

- **SAML:** in Medha, **Settings → Security → SAML single sign-on → Turn off**. This also turns off
  **Require SSO**, so passwords work again. People created through Okta who never set a Medha
  password can use **Forgot password** on the sign-in page (this needs Medha's email sending to be
  set up).
- **SCIM:** in Medha, **Turn off** (Revoke token). In Okta, set **Provisioning** back to **None**.
- **Okta connector:** in Medha, **Integrations → Okta → Disconnect**. In Okta, **Security → API →
  Tokens → Revoke**.
- Then deactivate the **Medha** app in Okta if nothing else uses it.
