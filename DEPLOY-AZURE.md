# Deploy the MCP server to Azure App Service

The same zip runs in two App Service apps on one plan. Each app keeps its own settings file in this repository, so you can
redeploy code to both without retyping anything:

| App | Settings file (kept in the repo) | Mock Copilot host `/dev` | "Open quality event" reads | App package |
|---|---|---|---|---|
| `$APP_MOCK` | `deploy/azure/appsettings.mock.json` | on | the built-in mock data agent (EVT00017905, EVT00018112, EVT00018240) | `env/.env.azure-mock` → **Quality Investigations-mock** |
| `$APP_REAL` | `deploy/azure/appsettings.real.json` | off | your Fabric data agent, as a service principal | `env/.env.azure-real` → **Quality Investigations-fabric** |

Locally nothing changes: `npm run dev` (mock) and `npm run dev:env` (your data agent) work as before.

**Why a service principal on App Service.** `FABRIC_AUTH=azcli` needs `az login`, which App Service doesn't have. Fabric data
agents don't support managed identities yet; they need a service principal
([Fabric: service principal authentication with data agents](https://learn.microsoft.com/fabric/data-science/data-agent-service-principal), preview).
`obo` (each user's own permissions) needs Entra SSO on the plugin, which isn't set up yet (see [Before you share it](#before-you-share-it)).
So the real app uses `client_credentials`, and the secret is stored in Key Vault. The app reads it with its managed identity.

> **Read this before step 5.** The plugin uses `auth: None`. Anyone who has the real app's URL can call it and read any
> quality event the service principal can read. Use the real app for a pilot only, give the service principal access to this
> data agent's workspace and data only, and stop the app when you aren't testing (`az webapp stop`).

**Contents:**
[What you need](#what-you-need) ·
[1 Variables](#1-variables) ·
[2 Build](#2-sign-in-test-and-build) ·
[3 Create the apps](#3-create-the-plan-and-the-two-apps) ·
[4 Mock app](#4-mock-app-settings-deploy-check) ·
[5 Fabric identity](#5-real-app-the-fabric-identity) ·
[6 Real settings](#6-fill-in-appsettingsrealjson-once) ·
[7 Real app](#7-real-app-settings-deploy-check) ·
[8 Copilot](#8-put-each-app-in-copilot) ·
[Redeploy](#redeploy-after-a-code-change) ·
[Switch one app](#switch-one-app-between-mock-and-real) ·
[Settings](#what-each-setting-does) ·
[Troubleshooting](#troubleshooting) ·
[Before you share it](#before-you-share-it) ·
[Clean up](#clean-up)

## What you need

- Azure CLI 2.60 or later (`az version`), Node.js 22 or later, and this project folder.
- An Azure subscription where you can create a resource group (Contributor). You also need role assignments in it (Owner or User Access Administrator) for the Key Vault steps.
- Permission to create an app registration in the tenant where Fabric is, or an Entra admin who gives you its app id and secret.
- A Fabric admin to turn on **Service principals can use Fabric APIs**, and Admin or Member on the workspace that has the data agent.
- The data agent **published**, and its MCP server URL (Fabric → data agent → Settings → Model Context Protocol).

**Shell.** The commands are bash: Azure Cloud Shell, WSL, macOS, Linux or Git Bash. In PowerShell 7 they run unchanged except
assignments: write `$RG = "rg-quality-investigations"` instead of `RG="rg-quality-investigations"`, and
`$SPN_APP_ID = az ad app create ...` instead of `SPN_APP_ID=$(az ad app create ...)`. Keep the quotes around `"@deploy/azure/…json"`.
PowerShell needs them.
Options go to `node scripts/…` directly rather than through `npm run … --`, because npm's PowerShell shim can drop the `--`.

## 1. Variables

App and vault names are global: add something unique, such as your alias.

```bash
SUB="<subscription name or id>"
LOCATION="eastus"
RG="rg-quality-investigations"
PLAN="asp-quality-investigations"
APP_MOCK="qi-mcp-mock-<unique>"
APP_REAL="qi-mcp-fabric-<unique>"
KV="kv-qi-<unique>"                 # 3-24 letters, digits and hyphens
SPN_NAME="qi-mcp-fabric-reader"
ZIP="deploy/build/quality-investigations-mcp-app.zip"
```

## 2. Sign in, test and build

```bash
az login
az account set --subscription "$SUB"
npm test
npm run azure:zip
```

`npm run azure:zip` writes `$ZIP` (12 files, about 55 KB): `package.json`, `server/` and the mock host and mock data agent in `dev/`.
It never includes `env/`, tests, `appPackage/`, saved real answers or local data. It uses forward slashes, which App Service on
Linux needs (zips made with Windows `Compress-Archive` can break). It also checks both settings files. At this point
`appsettings.real.json` shows `…` until you fill it in at step 6.

## 3. Create the plan and the two apps

```bash
az group create --name $RG --location $LOCATION
az appservice plan create --resource-group $RG --name $PLAN --is-linux --sku B1
az webapp list-runtimes --os linux                 # use NODE:24-lts if listed, else NODE:22-lts
az webapp create --resource-group $RG --plan $PLAN --name $APP_MOCK --runtime "NODE:24-lts"
az webapp create --resource-group $RG --plan $PLAN --name $APP_REAL --runtime "NODE:24-lts"
```

The same configuration goes on both apps:

```bash
az webapp config set --resource-group $RG --name $APP_MOCK --startup-file "node server/server.mjs" --always-on true --min-tls-version 1.2 --ftps-state Disabled --http20-enabled true
az webapp update --resource-group $RG --name $APP_MOCK --https-only true
az webapp log config --resource-group $RG --name $APP_MOCK --docker-container-logging filesystem

az webapp config set --resource-group $RG --name $APP_REAL --startup-file "node server/server.mjs" --always-on true --min-tls-version 1.2 --ftps-state Disabled --http20-enabled true
az webapp update --resource-group $RG --name $APP_REAL --https-only true
az webapp log config --resource-group $RG --name $APP_REAL --docker-container-logging filesystem
```

- App Service sets `PORT` itself; the server already listens on it.
- Keep **one instance**: drafts shared by chat and panel are held in memory. B1 starts with one instance; don't scale out.
- Always On needs Basic (B1) or higher. Both apps share the plan's cost.

## 4. Mock app: settings, deploy, check

```bash
az webapp config appsettings set --resource-group $RG --name $APP_MOCK --settings "@deploy/azure/appsettings.mock.json" --output none
az webapp deploy --resource-group $RG --name $APP_MOCK --src-path $ZIP --type zip
MOCK_HOST=$(az webapp show --resource-group $RG --name $APP_MOCK --query defaultHostName --output tsv)
npm run azure:smoke -- https://$MOCK_HOST EVT00017905
```

Expected (as observed against the zip started the way App Service starts it):

```
✔ 1. GET /health                  quality-investigations 1.3.0
✔ 2. MCP initialize               protocol 2025-06-18, MCP Apps on
✔ 3. tools/list                   5 tools
✔ 4. side panel (ui:// resource)  ui://quality-investigations/investigation-panel.html (46 KB)
✔ 5. mock Copilot host /dev       on at https://<host>/dev; Open quality event reads the mock data agent
✔ 6. new event from chat          filled DateOfDiscoveryEventDetail, EventSource, WhereEventOccurredEventDetail, ContainmentActionEventDetail, DescriptionEventDetail, Title
✔ 7. open EVT00017905             from the Fabric data agent (local mock) in 0.4 s: 40 fields filled
```

Open `https://$MOCK_HOST/dev` in a browser: it's the same mock Copilot chat and side panel as `npm run dev`. The first request
after a deploy can take 20 to 60 seconds while the app starts. If step 1 fails, wait and run it again, or watch
`az webapp log tail --resource-group $RG --name $APP_MOCK`.

## 5. Real app: the Fabric identity

**5a. Service principal.** Run this signed in to the tenant where Fabric is. If that tenant isn't the subscription's, run
`az login --tenant <Fabric tenant>` first, and sign back in to the subscription's tenant for 5b.

```bash
SPN_APP_ID=$(az ad app create --display-name $SPN_NAME --sign-in-audience AzureADMyOrg --query appId --output tsv)
az ad sp create --id $SPN_APP_ID --output none
TENANT_ID=$(az account show --query tenantId --output tsv)
echo $SPN_APP_ID $TENANT_ID                      # you need both in step 6
```

**5b. Key Vault and the secret.** The secret goes straight from Entra ID into Key Vault without being printed.

```bash
az keyvault create --resource-group $RG --name $KV --location $LOCATION --enable-rbac-authorization true
az role assignment create --assignee "$(az ad signed-in-user show --query id --output tsv)" --role "Key Vault Secrets Officer" --scope "$(az keyvault show --name $KV --query id --output tsv)"
az keyvault secret set --vault-name $KV --name fabric-client-secret --value "$(az ad app credential reset --id $SPN_APP_ID --append --display-name qi-mcp-app-service --years 1 --query password --output tsv)" --query id --output tsv
```

- If `secret set` says Forbidden, the role assignment hasn't reached the vault yet. Wait a minute and run it again.
- Some tenants don't allow client secrets on app registrations. Then you need a certificate or federated credential, which this server doesn't support yet.

**5c. Let the real app read the secret.**

```bash
az webapp identity assign --resource-group $RG --name $APP_REAL --output none
az role assignment create --assignee-object-id "$(az webapp identity show --resource-group $RG --name $APP_REAL --query principalId --output tsv)" --assignee-principal-type ServicePrincipal --role "Key Vault Secrets User" --scope "$(az keyvault show --name $KV --query id --output tsv)"
```

**5d. Give the service principal access in Fabric.** This is done in the Fabric portal, once.
1. A Fabric admin: Admin portal → Tenant settings → Developer settings → **Service principals can use Fabric APIs** → on, for
   the whole organization or a security group that contains `$SPN_NAME`.
2. The workspace with the data agent → **Manage access** → add `$SPN_NAME` as **Member** or **Contributor**.
3. Read access for `$SPN_NAME` on **every data source** of the data agent (lakehouse, warehouse, semantic model…). Sharing the
   data agent alone isn't enough. Data agents over a KQL database don't support service principals yet.

**5e. Recommended: prove the identity on your machine first.** This uses the same `fabric:check` you already know, with the
service principal instead of your `az login`:

```bash
az keyvault secret show --vault-name $KV --name fabric-client-secret --query value --output tsv   # prints the secret: copy it
```

In `env/server.env`, set `FABRIC_AUTH=client_credentials`, `FABRIC_TENANT_ID=<TENANT_ID>`, `FABRIC_CLIENT_ID=<SPN_APP_ID>`
and `FABRIC_CLIENT_SECRET=<the secret>`. Then:

```bash
npm run fabric:check -- EVT00017905
```

When it maps, put `FABRIC_AUTH=azcli` back and delete the secret from `env/server.env`. If it fails here, it will fail the
same way in Azure, but here you get the full step-by-step output ([README: When the panel can't read…](README.md#when-the-panel-cant-read-your-data-agents-answer)).

## 6. Fill in `appsettings.real.json` (once)

Replace the four `REPLACE-…` values in `deploy/azure/appsettings.real.json`. The file holds no secret, only a Key Vault
reference, so you can keep it in the repository.

| Setting | Value |
|---|---|
| `FABRIC_DATA_AGENT_MCP_URL` | Fabric → data agent → Settings → Model Context Protocol → MCP server URL |
| `FABRIC_TENANT_ID` | `$TENANT_ID` from 5a |
| `FABRIC_CLIENT_ID` | `$SPN_APP_ID` from 5a |
| `FABRIC_CLIENT_SECRET` | keep `@Microsoft.KeyVault(VaultName=…;SecretName=fabric-client-secret)` and put your `$KV` name in `VaultName` |

`npm run azure:zip` now shows `✔` for both files. It refuses common mistakes: `azcli` or `static` auth, a plain secret, a
data file outside `/home`, or a URL that isn't a data agent MCP URL.

## 7. Real app: settings, deploy, check

```bash
az webapp config appsettings set --resource-group $RG --name $APP_REAL --settings "@deploy/azure/appsettings.real.json" --output none
az webapp deploy --resource-group $RG --name $APP_REAL --src-path $ZIP --type zip
REAL_HOST=$(az webapp show --resource-group $RG --name $APP_REAL --query defaultHostName --output tsv)
npm run azure:smoke -- https://$REAL_HOST EVT00017905
az webapp log tail --resource-group $RG --name $APP_REAL          # [mapping] lines (field names only); Ctrl+C to stop
```

- Step 5 of the smoke test says `off (production mode)`.
- Step 7 says `from the Fabric data agent in … s: N fields filled`, followed by any notes, such as a value that isn't a drop-down option.
- If step 7 fails, the line shows the server's reason and a `→` hint ([Troubleshooting](#troubleshooting)).

## 8. Put each app in Copilot

Write each host into its package settings once (these files are kept too):

```
env/.env.azure-mock   MCP_SERVER_URL=https://<MOCK_HOST>/mcp
env/.env.azure-real   MCP_SERVER_URL=https://<REAL_HOST>/mcp
```

```bash
node scripts/package.mjs --env azure-mock     # appPackage/build/appPackage.azure-mock.zip  → "Quality Investigations-mock"
node scripts/package.mjs --env azure-real     # appPackage/build/appPackage.azure-real.zip  → "Quality Investigations-fabric"
```

The first run writes a new `TEAMS_APP_ID` into each env file. Keep it, so the next upload updates the same app.

Upload each package in Teams: Apps → Manage your apps → **Upload a custom app**. Or use the Agents Toolkit CLI:

```bash
npm install -g @microsoft/m365agentstoolkit-cli
atk install --file-path appPackage/build/appPackage.azure-real.zip -i false
```

Then open https://m365.cloud.microsoft/chat and pick the agent. `-developer on` shows which functions ran.

## Redeploy after a code change

Settings stay on each app, so only the code moves:

```bash
npm test
npm run azure:zip
az webapp deploy --resource-group $RG --name $APP_MOCK --src-path $ZIP --type zip
az webapp deploy --resource-group $RG --name $APP_REAL --src-path $ZIP --type zip
npm run azure:smoke -- https://$MOCK_HOST EVT00017905
npm run azure:smoke -- https://$REAL_HOST EVT00017905
```

If you changed tool definitions or field descriptions, also run `node scripts/package.mjs --env azure-mock` / `--env azure-real`
and upload the packages again. A deploy restarts the app, which clears open drafts (unsaved panels).

## Switch one app between mock and real

If you'd rather run a single app, apply the other settings file. Each file sets the three settings that decide the mode
(`QI_DEV_HARNESS`, `FABRIC_DATA_AGENT_MCP_URL`, `FABRIC_AUTH`). Applying one over the other switches cleanly; the tests check
both directions. App Service restarts the app when settings change.

```bash
az webapp config appsettings set --resource-group $RG --name $APP_REAL --settings "@deploy/azure/appsettings.mock.json" --output none   # → mock
az webapp config appsettings set --resource-group $RG --name $APP_REAL --settings "@deploy/azure/appsettings.real.json" --output none   # → real
```

- The two modes save to different files (`quality-events.mock.json` / `quality-events.json`), so edits saved against mock data never overlay real Fabric records.
- Its Copilot app keeps its name, so remember which mode it's in. `npm run azure:smoke` step 5 tells you.

**Mock Copilot host + real Fabric in Azure** works if you set `QI_DEV_HARNESS=1` on the real app. Don't: it puts a public web
page in front of real data. Use `npm run dev:env` locally with the same service principal (5e) instead.

## What each setting does

| Setting | mock | real | What it does |
|---|---|---|---|
| `QI_DEV_HARNESS` | `1` | `0` | `1` serves the mock Copilot host at `/dev` and, when `FABRIC_DATA_AGENT_MCP_URL` is empty, the mock data agent at `/dev/fabric/mcp` |
| `FABRIC_DATA_AGENT_MCP_URL` | empty | your URL | Where "Open quality event" asks. Empty plus `QI_DEV_HARNESS=1` means the built-in mock |
| `FABRIC_AUTH` | `none` | `client_credentials` | How the server gets a Fabric token (`server/fabric.mjs`) |
| `FABRIC_TENANT_ID`, `FABRIC_CLIENT_ID` | – | your ids | The service principal |
| `FABRIC_CLIENT_SECRET` | – | Key Vault reference | Resolved by App Service with the app's managed identity, never stored in the app settings |
| `FABRIC_SCOPE` | – | `https://api.fabric.microsoft.com/.default` | Token audience. If Entra issues a token but Fabric answers 401, try `https://analysis.windows.net/powerbi/api/.default` (the scope the Fabric service principal article uses) |
| `FABRIC_TIMEOUT_MS` | – | `120000` | Data agents can be slow. App Service ends any request after 230 seconds |
| `FABRIC_DATA_AGENT_LABEL` | – | `Fabric data agent` | The name the panel shows |
| `QI_DATA_FILE` | `/home/data/quality-events.mock.json` | `/home/data/quality-events.json` | Events saved in the app. `/home` is the only folder that survives restarts and deploys |
| `QI_LOG_MAPPING` | `1` | `1` | `[mapping]` lines in the log stream: field names only, never values. Set `0` once the mapping is confirmed |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `false` | `false` | No `npm install` on deploy: the server has no dependencies |

All other server settings are in `env/server.env.example` and can be added to either file. `npm run azure:zip` flags names
the server doesn't read.

## Troubleshooting

| What you see | Do this |
|---|---|
| Smoke step 1: `HTTP 502/503` or no answer | The app is starting or crashed: `az webapp log tail --resource-group $RG --name <app>`. Check the startup command (`az webapp config show --resource-group $RG --name <app> --query appCommandLine`) and the runtime. |
| Log: `Cannot find module '/home/site/wwwroot/server/server.mjs'` | Deploy the zip from `npm run azure:zip`. A zip with backslash paths or an extra top folder won't start. |
| Step 7: `…must be set for this FABRIC_AUTH mode` | A `FABRIC_*` value is empty. If it's `FABRIC_CLIENT_SECRET`, the Key Vault reference didn't resolve: portal → app → Settings → Environment variables shows its status. Check 5c and run `az webapp restart`. |
| Step 7: `(401 invalid_client 7000215)` | Wrong or expired secret. Run 5b's `secret set` again, then `az webapp restart` (Key Vault references refresh every 24 hours otherwise). |
| Step 7: `(400 unauthorized_client 700016)` | `FABRIC_CLIENT_ID` isn't an app in `FABRIC_TENANT_ID`, for example because the service principal was created in another tenant. |
| Step 7: `access denied (HTTP 401/403)` | 5d: the tenant setting, the workspace role, and read access on every data source. Then try the other `FABRIC_SCOPE`. |
| Step 7: `lists no tools` / `HTTP 404` | Publish the data agent and copy the MCP URL again. |
| Step 7: `…not with a record the panel can read` | Run 5e on your machine, then `npm run fabric:check -- <EVT> --save` and `npm run fabric:diagnose` ([README](README.md#when-the-panel-cant-read-your-data-agents-answer)). |
| Step 7: `could not reach Microsoft Entra ID` | The app's outbound traffic is blocked (VNet integration, NSG, firewall). It needs `login.microsoftonline.com` and `api.fabric.microsoft.com`. |
| `az webapp deploy` fails with 401/403 | You need Contributor (or Website Contributor) on the app; `az account show` shows who you are. |
| Copilot doesn't call the server | `MCP_SERVER_URL` in `env/.env.azure-*` must be `https://<host>/mcp`. Package and upload again. |

## Before you share it

- **Inbound authentication.** Until the plugin uses Microsoft Entra SSO, anyone with the URL can call the MCP server.
  - The fix is threefold: Entra SSO on the plugin (an auth config, and `OAuthPluginVault` in `appPackage/ai-plugin.json`), token validation on the server (App Service authentication or code in `server.mjs`), and `FABRIC_AUTH=obo`, so each user only sees what Fabric lets them read.
  - These steps don't set that up.
- **One instance.** Drafts live in memory. A restart or deploy clears open panels, and scaling out would split them. A shared store (Redis or a table) is needed before scaling.
- **Saved events** are plain JSON in the app's `/home/data`. Agile PQM isn't written to.
- **Secret lifetime.** One year (`--years 1`). Rotate with 5b's `secret set` command, then `az webapp restart`.
- **Fabric compliance boundary.** Answers consumed over MCP leave Fabric's boundary; check that's acceptable for this data.
- **The mock app** serves `/dev` publicly, with mock data only.

## Clean up

```bash
az webapp stop --resource-group $RG --name $APP_REAL       # pause the real app between tests
az group delete --name $RG --yes                           # apps, plan and Key Vault (the vault name stays reserved while soft-deleted)
az ad app delete --id $SPN_APP_ID                          # the service principal
```
