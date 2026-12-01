# Quality Investigations – MCP App plugin for Microsoft 365 Copilot Chat

A declarative agent for Microsoft 365 Copilot whose MCP server returns an **MCP App** (an interactive `ui://` view).
When a user talks about a quality event in Copilot Chat, the agent opens a **quality event form in the side panel**
(text boxes and drop-downs) **filled from the conversation**, and keeps filling it as the user adds details in chat.
The form has the columns of an **Agile PQM EVT record**, and existing events are read by EVT number from a **Microsoft Fabric data agent** over MCP.

```
Copilot Chat ──► declarative agent ──► this MCP server (/mcp)
                                         ├─ open_investigation_panel   new: filled from chat · existing: read from Fabric ──► side panel (ui://)
                                         ├─ update_investigation_draft chat details → the open form (no new panel)
                                         ├─ investigation_draft_sync   panel ⇄ draft (app-only: polling, user edits, restore)
                                         ├─ save_investigation         Save button
                                         └─ list_investigations
                       open (existing) ──► Fabric data agent MCP server (one tool, natural-language question, Fabric token)
```

**Contents:**
[Quick start](#quick-start) ·
[The quality event record](#the-quality-event-record) ·
[Chat → side panel](#chat--side-panel) ·
[Fabric data agent → side panel](#fabric-data-agent--side-panel) ·
[Where the mappings and templates live](#where-the-mappings-and-templates-live) ·
[Run it locally](#run-it-locally) ·
[Put it in Microsoft 365 Copilot](#put-it-in-microsoft-365-copilot) ·
[Deploy to Azure App Service](DEPLOY-AZURE.md) ·
[Project layout](#project-layout) ·
[Before production](#before-production) ·
[Appendix: field-by-field mapping](#appendix-field-by-field-mapping)

## Quick start

Requires Node.js 22+. No `npm install` needed.

```bash
npm test                                    # 55 tests (one of them runs once you've saved answers from your data agent)
npm run dev                                 # http://localhost:3000/dev: mock Copilot host + mock Fabric data agent
npm run fabric:check:mock -- EVT00017905    # how the mock data agent's answer maps onto the form
npm run fabric:check -- EVT00017905         # the same for your real data agent (needs env/server.env and az login)
npm run fabric:check -- EVT00017905 --save  # ...and keep its exact answer in dev/fixtures/real/
npm run fabric:diagnose -- dev/fixtures/real/EVT00017905.json   # why that answer does or doesn't map, step by step
npm run dev:env                             # mock Copilot host + your real data agent
npm run azure:zip                           # the zip for Azure App Service, and a check of its two settings files
npm run azure:smoke -- https://<host> EVT00017905   # a hosted server, end to end, without Copilot
```

To host it in **Azure App Service** with one app on the mock data agent and one on your real data agent, each with its own
settings file kept in `deploy/azure/`, follow [DEPLOY-AZURE.md](DEPLOY-AZURE.md).

If your data agent's answer looks right but the panel says it **isn't a record the panel can read**, follow
[When the panel can't read your data agent's answer](#when-the-panel-cant-read-your-data-agents-answer).

## The quality event record

`server/schema.mjs` is the single place that defines the record. Field keys are the **column names the Fabric data agent returns**
(for example `EventSource`, `WhereEventOccurredEventDetail`, `DateEventOccuredEventDetail`), so one JSON shape flows through the
panel, the tools, the local store and the Fabric question. The panel's sections and controls, the tool input schemas, validation,
the Fabric question and the answer mapping are all generated from it.
[Appendix: field-by-field mapping](#appendix-field-by-field-mapping) lists every column.

| Panel section | Columns |
|---|---|
| **Event** (Event Originator, §7.1.4) | Title, EventSource ▾, WhereEventOccurredEventDetail ▾, ReportingSite, Sbu, DateEventOccured, DateOfDiscovery, Originator, QualityRepresentative, Description, ContainmentAction, Brands, OtherPotentiallyImpactedPlants |
| **Affected items** (§7.1.5) | ItemNumber, LotNumber, ItemDescription, ItemType, QuantityOfImpactedMaterial, Disposition ▾, SupplierCms |
| **Classification** (QR, §7.2) | ClassificationLevel ▾, ImpactedQmsArea, RegulatoryProfile ▾, RegulatoryImpact, BusinessImpact, ConsumerCustomerImpact, InternalProcessImpact, CostOfPoorQuality, BusinessImpactRationale, AssociatedCaPa ▾, AdditionalApprovalRequired ▾, Impact_to_qms |
| **Investigation and correction** (IL, §7.3–7.4) | InvestigationLead, Investigating_site, InvestigationStartDate, InvestigationEndDate, InvestigationDueDate, Causes, Correction |
| **Record history** (read-only, Agile workflow) | Status, DateOriginated, DateSubmitted, DateReleased, Approval_date, Additional_approval_date, Action_date, FinalCompleteDate, Orig_investn_due_date, Num_of_extns, Last_extn_approval_date |

(Suffixes `EventDetail` / `EventClassification` / `AffectedItems` omitted above. ▾ = drop-down.)

- **Drop-down values** come from WKI0000232 Rev 009: Event Source (App. 3), Where Event Occurred (App. 4), Regulatory Profile (App. 8),
  Disposition (App. 9), Classification Level (§7.2.2), Yes/No. Confirm them against the current revision in Agile.
- **Text boxes where the value list wasn't available**: Impacted QMS Area, the impact ratings (`A`, `2`, …), Causes, sites and SBU.
  Add their lists to `schema.mjs` to make them drop-downs (see [Common changes](#common-changes)).
- **Required to save** (§7.1.4–7.1.5): Event Source, Where Event Occurred, Description, Containment Action(s), Item Number, and Lot Number
  unless Item Number is `NOMATERIAL`.
- **Dates** are shown and stored as `YYYY-MM-DD`; Agile's `20-JUN-23` and `02-AUG-2023 00:08:26` are converted.
- **New events** start in status `Initiate`; the Classification, Investigation and Record history sections start collapsed.
  Opening an existing event expands every section that has values.
- **Save** stores the event **in this app** (`LOCAL-EVT-0001`-style number for new events, the EVT number for Fabric records),
  not in Agile PQM.

## Chat → side panel

### The path a chat detail takes

```
user's message ─► Copilot model (in /dev: the mock agent) ─► open_investigation_panel (new) / update_investigation_draft (form open)
                      │ typed field values                                    │ chatContext = the user's own words
                      ▼                                                       ▼
          validateEvent()  schema.mjs                               extractFromText()  extract.mjs
          values not in a list are dropped                          values not in a list are dropped
                      └─────────────────► merge (model wins, see rules) ◄─────┘
                                                   ▼
                       draft  drafts.mjs ──► panel: first tool result, then investigation_draft_sync every 3 s
                         ▲                         │  field set · tag "From chat" · flash
                         └──── user's edits ◄──────┤
                                                   └─► ui/update-model-context: current values, empty fields, draftId ─► Copilot
```

1. **Tool choice.** Copilot's model follows `appPackage/instruction.txt` and the tool descriptions (`TOOLS` in `server/server.mjs`):
   `open_investigation_panel` for a new event (even "start a new quality event" with no details), `update_investigation_draft`
   when a form is already open. In `/dev`, the rule-based mock agent makes this choice instead (`agentRespond()` in `dev/host.html`).
2. **Two kinds of arguments.**
   - **Typed field values**: one argument per editable column, generated from `FIELDS` (`EVENT_PROPERTIES` in `schema.mjs`).
     Drop-downs become `enum`s, and each field's `model` text becomes its description.
   - **`chatContext`**: the user's own words, verbatim.
   - Read-only columns aren't tool inputs.
3. **The model's values are checked.** `validateEvent(…, { partial: true })` runs each value through `normalizeValue()`.
   - List values are matched to an option: by case, singular or plural, `SYNONYMS`, and Yes/No words.
   - Dates become `YYYY-MM-DD`, and numbers are cleaned.
   - A value that fits no option is **dropped**, never shown.
4. **The extractor fills the gaps.** `extractFromText(chatContext)` reads 16 fields by rules (see the appendix).
   - Values not in a drop-down list are discarded.
   - Following WKI0000232, it never sets Classification Level, Associated CAPA, Causes, Correction or Disposition.
   - It keeps root-cause and classification sentences out of the Description.
5. **Merge.**
   - For a new event, the model's values win over the extractor's, and Status starts at `Initiate`.
   - For an update, the [merge rules](#merge-rules) apply.
   - The result is a server-side **draft**, and every field is tagged `chat`.
6. **The panel.**
   - The first tool result reaches the panel as `structuredContent`: values, sources, lists, required fields and notices (`fillForm()`).
   - Later changes arrive through the panel's `investigation_draft_sync` poll every `QI_PANEL_POLL_MS` (default 3 s) (`applyRemote()`).
   - Each field is set; a drop-down only accepts a value from its own list.
   - Each field is tagged **From chat** and flashes.
   - The banner says "Filled N fields from the conversation. Check the ones tagged From chat."
7. **Back to Copilot.** About a second after a change, the panel sends `ui/update-model-context` with its current values, the empty
   Event and Affected-items fields, and the draftId. That's how the model knows what is already filled and which draft to update.
8. **Save** validates again, this time with the required fields.

### Merge rules

What happens to a field **that already has a value** when a new value arrives from chat:

| New value from | Fields | Result |
|---|---|---|
| The model (a typed argument) | any editable field | **replaced**: the latest message wins (unless `onlyEmpty=true`) |
| The extractor, "inferred" fields (`INFERRED_FIELDS`) | Title, Event Source, Where Event Occurred, Item Description, Date of Discovery, Reporting Site | **kept**: these only fill empty fields |
| The extractor, stated facts | Lot, Item, Quantity, SBU, Brands, Originator, Quality Representative, Investigation Lead | **replaced** |
| The extractor, text fields (`APPEND_FIELDS`) | Description, Containment Action(s) | **new sentences appended**; sentences already there are skipped |
| The **Fill from chat** button (`onlyEmpty=true`) | any | **kept** |

**What the user typed in the panel** is sent to the draft on the next sync. After that, a later chat value follows the rows above.
For example, a lot number the user typed is replaced when the chat later states a different lot, but a Title the user typed stays.
Edits not yet sent are never overwritten. (Rules: `INFERRED_FIELDS` and `APPEND_FIELDS` in `server/server.mjs`, `updateDraft()` in `server/drafts.mjs`.)

### Mock host vs Microsoft 365 Copilot

| | Mock host (`/dev`) | Microsoft 365 Copilot |
|---|---|---|
| Chooses the tool | `agentRespond()` in `dev/host.html` (regex rules) | the model, from `instruction.txt` and the tool descriptions |
| Typed field values | **none**, only `chatContext` | any of the 39 editable fields, plus `chatContext` |
| `chatContext` | start: the whole transcript · update: the latest message · Fill from chat: the whole transcript with `onlyEmpty` | the user's words as the model copies them (asked to include earlier messages) |
| Who fills the fields | `extract.mjs` alone (16 fields) | the model first; `extract.mjs` fills what it left empty |
| Knows the draftId from | the last panel it opened | the tool result and `ui/update-model-context` |
| Repeatable | yes: same words, same form | varies with the model and the wording |
| **The same in both** | `validateEvent()`, the extractor, the merge rules, drafts, polling, the panel, tags and Save | |

So the mock host shows the **floor**: what the server fills when the model passes nothing but the user's words.
Copilot can fill more, for example Date Event Occurred, Item Type and Supplier / CMS, which the extractor doesn't read.
Where the model and the extractor disagree, the model's value is used, unless the model's value isn't a list option.
In that case it's dropped and the extractor's value is used: a model value of `Line 3` for Where Event Occurred is dropped, and the extractor's `Packaging` stays.

### What the mock host fills (observed)

The numbered chips at `/dev`, in order, produce this form (no model involved, extractor only):

| Field | Value in the panel | Filled by |
|---|---|---|
| Event Source · Where Event Occurred | Plant · Packaging | chip 2 (start) |
| Title | Underfilled 500 mL bottles on Line 3 | chip 2 |
| Description | We found underfilled 500 mL bottles on Line 3 this morning, lot L2611-07A, … | chip 2 |
| Date of Discovery | today ("this morning") | chip 2 |
| Lot Number · Quantity | L2611-07A · 800 units | chip 2 |
| Item Number · Reporting Site · SBU | 30012345 · York_1004 · HW - Laundry | chip 3 |
| Quality Representative | Priya Shah | chip 3 |
| Containment Action(s) | The lot is on QA hold and the line was stopped. | chip 3 |
| Containment Action(s) | … + The supervisor was notified at 07:00 and the held pallets were placed on hold in cage B. | chip 4 (appended) |
| Originator | Jordan Patel | chip 4 |
| Status | Initiate | new event |

Still empty: Date Event Occurred, Brands, Other Potentially Impacted Plants, Item Description, Item Type, Disposition, Supplier / CMS,
and the Classification, Investigation and Record history sections (by design).

**The same event from chat and from Fabric.** EVT00017905's own wording, typed in chat:

> On 06-19-23 at 0821 the VMS Lab BioCold Room went above the acceptable range for humidity (>65%RH) and remains out of range for a
> timeframe exceeding 24 hours. VMS Manager and Maintenance team were notified. Maintenance ticket 10581640 was submitted. No material
> was impacted. Reporting site is York_1004, SBU HW - VMS. Melissa Gladfelter is the originator. Ethan Courtney is the quality
> representative. Start a new quality event.

| Field | From chat (extractor only) | From Fabric (EVT00017905) |
|---|---|---|
| Event Source · Where Event Occurred | Plant · QC Labs | Plant · QC Labs (`QC Lab`) |
| Reporting Site · SBU · Originator · Quality Representative | York_1004 · HW - VMS · Melissa Gladfelter · Ethan Courtney | the same |
| Description · Containment Action(s) | the same text | the same text |
| Title | The VMS Lab BioCold Room went above the acceptable range for humidity (>65%RH) and… | Product/Performance/Design-Lab NC (BioCold Room OOT for Humidity) |
| Date of Discovery | 2023-06-19 (the first date in the text) | 2023-06-20 |
| Date Event Occurred | — (the extractor doesn't read it) | 2023-06-20 |
| Item Number | NOMATERIAL ("No material was impacted") | — (empty in Agile) |
| Classification, Investigation, Record history | — (never from chat) | 28 values |

Two limits of the extractor show up here, and the model in Copilot can do better on both:
- It puts the first date it finds into Date of Discovery.
- It builds the Title from the first sentence, not from Agile's "Category-Subcategory NC (…)" pattern.
  To have the model follow that pattern, describe it in the Title field's `model` text in `schema.mjs`.

### How to check the chat mapping

1. **`npm test`** covers the extractor (`test/extract.test.mjs`), the server side (`test/server.test.mjs`: new events filled from
   chat, model values win, invalid guesses dropped, blank start then details, appends, the mapping log), and the panel against a
   simulated host (`test/widget.test.mjs`: tags, polling, user edits kept).
2. **`npm run dev` → http://localhost:3000/dev.**
   - Use the chips, or type your own messages.
   - In the panel, check the **From chat** tags, the flash on updated fields and the banner.
   - On the page, **What Copilot knows from the panel** shows the latest `ui/update-model-context` (what the model will see).
   - The server console prints one `[mapping]` line per tool call: which fields came from the **model**, which from the **extractor**,
     which were **dropped**, and which actually **changed**. It shows field names only, never values:
     ```
     [mapping] {"tool":"update_investigation_draft","draftId":"D-…","onlyEmpty":false,"model":[],
                "extractor":["ItemNumberAffectedItems","EventSource","ContainmentActionEventDetail"],"dropped":[],
                "changed":["ItemNumberAffectedItems","ContainmentActionEventDetail"]}
     ```
     (`EventSource` was found again but not changed: it's an inferred field and was already filled.)
3. **In Microsoft 365 Copilot**:
   - Set `QI_LOG_MAPPING=1` where the server runs to get the same `[mapping]` lines. That's the only place that shows what the model
     sent versus what the extractor added; the panel tags both as From chat.
   - Type `-developer on` in Copilot Chat. Its debug card lists the functions selected and executed, with their responses.
     The response of `open_investigation_panel` lists "Filled from the conversation: …" and "Still empty: …".

## Fabric data agent → side panel

A published Fabric data agent is an MCP server with one tool that answers a natural-language question
(`https://api.fabric.microsoft.com/v1/mcp/workspaces/{WorkspaceId}/dataagents/{DataAgentId}/agent`). `server/fabric.mjs` is the MCP
client for it. It runs `initialize`, then `tools/list` to find the tool and its question argument, then `tools/call`. It handles
JSON and SSE responses and sends a Fabric token (`FABRIC_AUTH`).

### The path an answer takes

```
"Open EVT00017905" ─► open_investigation_panel({ investigationId })
   1 number check ─► 2 question ─► 3 data agent ─► 4 parse ─► 5 columns → fields ─► 6 values → panel values ─► 7 right record?
   ─► 8 overlay + notices ─► 9 panel: field set · tag "Fabric" · sections opened · badges · banner ─► 10 Save (this app only)
```

1. **Number check**: `INVESTIGATION_ID_RE` (`fabric.mjs`) allows letters, digits and `. _ - /`, 2–64 characters, before anything is
   sent. This stops a "number" from carrying instructions into the question.
2. **Question**: `buildQuestion(id)` (`fabric.mjs`) asks for:
   - the event whose `Number` is exactly the id;
   - one JSON object with exactly the 51 `COLUMNS` (`schema.mjs`), in your data agent's order;
   - `""` for missing values, or `{"notFound": true}`.

   Replace it with `FABRIC_QUESTION_TEMPLATE` (`{id}` and `{fields}` are filled in).
3. **Data agent**: `askDataAgent()` sends the question and returns the answer text (its text blocks joined with a line break,
   as in Microsoft's own client sample), `structuredContent` if the tool sends any, and the raw MCP result.
4. **Parse**: `interpretAnswer()` uses `structuredContent` only when it holds the record. Fabric data agents have been
   [reported](https://github.com/microsoft/vscode/issues/290063) to put only citation metadata there (`deepLinkUrl`, `artifactName`)
   and the answer in the text, so otherwise the text is read. `parseDataAgentAnswer()` tries these shapes in order:
   - a ```` ```json ```` block;
   - the first JSON object or array anywhere in the text;
   - **the same JSON after repairs**, only when the strict parse found nothing (`repairJson()`). It repairs only defects with one
     possible meaning: raw line breaks or tabs inside values, invisible or no-break spaces, backslashes JSON doesn't allow (`\_`, `\'`),
     a comma just before `}` or `]`, and an answer encoded twice. Each repair is reported (`repaired`). Curly or single quotes,
     comments, `...` and a cut-off answer aren't guessed;
   - a markdown table (`Field | Value`, or one row per record);
   - `Key: value` lines (at least 3).

   The shape it found is reported as the format: `json`, `table`, `key-value` or `structured`.
5. **Columns → fields**: `mapRow()` looks each column name up in `COLUMN_INDEX` (`fabric.mjs`). It ignores case, spaces and
   punctuation, and accepts:
   - the exact column name;
   - the panel label (`Event Source`);
   - the column without Agile's `EventDetail` / `EventClassification` / `AffectedItems` suffix (`ReportingSite`, `Description`);
   - an id alias (`id`, `EventNumber`, `EVT Number`, …).

   An exact column wins over an alias, and unknown columns are ignored.
   Empty markers (`""`, `null`, `none`, `n/a`, `-`, `—`, `not available`) are skipped.
6. **Values → panel values**: `normalizeValue()` (`schema.mjs`) does this, the same function the chat path uses:
   - **list values** (`normalizeOption()`): exact, singular or plural, `SYNONYMS`, and Yes/No words (`Y`/`N`, `true`/`false`);
   - **dates** (`parseDate()`): `20-JUN-23`, `02-AUG-2023 00:08:26`, ISO and `6/20/2023` become `YYYY-MM-DD`, and date-time fields keep the time;
   - **numbers**: `1,240.00` becomes `1240.00`;
   - **text**: a length check.

   A value that doesn't fit goes to `unmapped` with a reason; read-only dates and numbers that can't be parsed are shown as they are.
7. **Right record**: only the row whose `Number` equals the requested id is used, or a single row without a Number.
   - Any other answer counts as **not found**, and so does `{"notFound": true}` or prose such as "couldn't find" (`NOT_FOUND_TEXT`).
   - An answer with no recognisable record is an error that quotes its first 400 characters.
8. **Overlay**: `loadExisting()` (`server/server.mjs`):
   - tags each field `fabric`;
   - turns each `unmapped` entry into a notice ("Classification Level: the Fabric data agent value "Critical" isn't a drop-down option, so it was left empty.");
   - lays edits already saved in this app on top (tag `local`, plus a notice).
9. **Panel**: the draft's values arrive as `structuredContent`, and `fillForm()` sets each control.
   - A drop-down only accepts a value from its own list, a second guard.
   - Fields are tagged **Fabric** or **Saved in app**.
   - Sections with values open, with counts.
   - The header shows Number, Status and Classification badges.
   - The banner reads "Loaded from the Fabric data agent", plus any notices.
   - The read-only Record history fields are shown but never sent back.
10. **Save** validates and stores only the editable fields, under the same EVT number, **in this app**. The data agent is read-only.
    If Fabric is unreachable later, the saved copy is shown with a note.

### Mock data agent vs your real data agent

| | Mock data agent | Your Fabric data agent |
|---|---|---|
| Started by | `npm run dev` (served at `/dev/fabric/mcp`), `npm run fabric:check:mock` (in-process), `npm run mock-fabric` (port 3100) | published in Fabric; URL in `env/server.env` |
| Code | `dev/mock-fabric-data-agent.mjs` | Fabric |
| Auth | none | `FABRIC_AUTH` (`azcli` for local testing) |
| MCP protocol | the same: session id, SSE, one tool (`QualityInvestigationsDataAgent`, argument `userQuestion`) | the same; tool and argument names are discovered at run time |
| What it does with the question | finds the EVT number with a regex and **ignores the rest** (column list, JSON and `notFound` instructions) | a model reads the question, queries your data sources and writes the answer |
| Records | EVT00017905: **the record your data agent returned** (the JSON you shared, unchanged, in `dev/fixtures/EVT00017905.json`). EVT00018112, EVT00018240: made up | whatever your tables hold |
| Answer shape | fixed per record: a ```` ```json ```` block (EVT00017905); a `Field \| Value` table (EVT00018112); `Key: value` lines with short column names (EVT00018240) | usually the JSON asked for, but it can vary from run to run (prose around it, renamed columns, reformatted values) |
| JSON written by | `JSON.stringify`: always valid | a language model: it can contain defects that look fine in a terminal ([When the panel can't read…](#when-the-panel-cant-read-your-data-agents-answer)) |
| `structuredContent` | citation metadata only (`deepLinkUrl`, `artifactName`), as reported for real data agents | possibly citation metadata; used only if it holds the record |
| Values that need mapping | `QC Lab`, `20-JUN-23`; `Y`, `N`, `Non Regulated`, `1,240.00`; `Receiving`; `Critical` (not a WKI level → notice) | your data's |
| Not found | prose: "I couldn't find any quality event …" | `{"notFound": true}` or prose |
| Speed | 250 ms in `npm run dev`, none in tests and `fabric:check:mock` | seconds; `FABRIC_TIMEOUT_MS` (default 45 s) |
| **Mapping code** | **identical**: `interpretAnswer()` → `mapRow()` → `normalizeValue()` → `loadExisting()` → panel. Nothing in the mapping knows which agent answered. | |

So the mock proves the mapping code, and the real check proves that your data agent answers in a shape that code reads.
The mock's EVT00017905 record is the one your data agent returned, so both checks should print the same "What the side panel would
show" section for EVT00017905. Any difference means your data agent answers differently today (shape, column names or values).

### How to check the Fabric mapping

1. **`npm test`**:
   - `test/fabric.test.mjs` maps your EVT00017905 answer and checks every column, the Agile dates, `QC Lab`, the read-only
     columns, all three answer shapes, alias precedence, values outside the lists, and that mock and in-process mock print the same mapping.
   - `test/server.test.mjs` and `test/widget.test.mjs` cover the tool result and the filled panel.
2. **Side by side, mock and real** (step 3 of the output is "What the side panel would show"):
   ```bash
   npm run -s fabric:check:mock -- EVT00017905 > mock.txt
   npm run -s fabric:check -- EVT00017905 > real.txt
   diff mock.txt real.txt                         # Windows: fc mock.txt real.txt
   ```
   The URL, auth, timing and raw-answer lines always differ. Compare **Parsed as**, each field value, the **⚠** lines and
   **N of 50 fields filled**. For other numbers (not in the mock), read `fabric:check` alone:

   | `fabric:check` shows | Meaning | Change |
   |---|---|---|
   | `Parsed as: json` | the data agent returned the JSON asked for | nothing |
   | `Parsed as: json (after repairing …)` | the JSON had defects with one possible meaning, and they were repaired | optional: tell the data agent to return valid JSON |
   | `Parsed as: table` / `key-value` | another shape, read anyway | optional: tell the data agent to return JSON |
   | a field shows `—`, but the raw answer has a value for it | the column name isn't recognised | an alias in `COLUMN_INDEX`, or the exact name in the data agent's instructions |
   | ⚠ … isn't a drop-down option | the value isn't in the list | a `SYNONYMS` entry, or the option itself if it's valid per WKI |
   | ⚠ … isn't a date the panel can read | an unknown date format | `parseDate()` |
   | fewer fields filled than expected | the data agent left columns out | the data agent's instructions, or `FABRIC_QUESTION_TEMPLATE` |
   | ✖ Not found | number format or table | `npm run fabric:check -- --ask "List 5 quality event numbers"` |
   | ✖ isn't a record the panel can read | no JSON that parses, no table, no `Key: value` lines; section **4. Why, step by step** names the cause | [When the panel can't read…](#when-the-panel-cant-read-your-data-agents-answer) |
3. **In the panel**: `npm run dev:env` → http://localhost:3000/dev → `Open quality event EVT…`.
   - Check the banner, the **Fabric** tags, the section counts, the badges and any notices.
   - The server console's `[mapping]` line shows the format, the fields that came from Fabric, any `unmapped` fields with the
     reason, and the fields overlaid from this app's store (`savedInApp`).
4. **Keep real answers as tests**: `npm run fabric:check -- EVT00017905 --save` keeps the exact MCP result in
   `dev/fixtures/real/EVT00017905.json`. `npm test` then runs `test/real-answers.test.mjs` on every saved answer, and fails, with the
   step-by-step diagnosis as its message, when one stops mapping (for example after the data agent's instructions change).
   To pin the values the panel shows, add `dev/fixtures/real/EVT00017905.expected.json`:
   ```json
   { "WhereEventOccurredEventDetail": "QC Labs", "DateOfDiscoveryEventDetail": "2023-06-20", "Status": "Closed" }
   ```
   To have the mock data agent serve that record too, add it to `EVENTS` in `dev/mock-fabric-data-agent.mjs`.

### When the panel can't read your data agent's answer

"The answer isn't a record the panel can read" means **nothing in the answer parsed**: no JSON that `JSON.parse` accepts, no markdown
table and no `Key: value` lines. (When the JSON parses but the Number or the column names don't match, you get **Not found** instead.)
An answer can look just like the mock's in a terminal and still fail. What breaks it is often invisible, such as a tab or line break
inside a value, a no-break space or a curly quote, or it's at the end, where the answer is cut off.

1. **Run the check again with this version**, which repairs several of these causes:
   ```bash
   npm run fabric:check -- EVT00017905
   ```
   - `Parsed as: json (after repairing …)`: it maps now, and the note says what was repaired.
   - Still ✖: section **4. Why, step by step** follows. The **Cause and fix** lines at the end say what to change.
2. **Save the exact answer.** A terminal can't show invisible characters, and copying from it loses them. `--save` keeps the MCP
   result byte for byte, with `structuredContent`:
   ```bash
   npm run fabric:check -- EVT00017905 --save        # → dev/fixtures/real/EVT00017905.json
   ```
3. **Diagnose it offline**, with no connection or sign-in, as often as you like:
   ```bash
   npm run fabric:diagnose -- dev/fixtures/real/EVT00017905.json
   npm run fabric:diagnose -- answer.txt EVT00017905   # or any answer text you copied, for example from the Fabric portal
   ```
   It runs the server's own parser and mapping, in six steps: **1** what the data agent sent (text blocks, `structuredContent`),
   **2** where the JSON starts and whether it closes, **3** what `JSON.parse` says, with the line, the column and the field,
   **4** every character or piece of syntax JSON doesn't allow, **5** whether the server's repairs make it valid, **6** the Number and
   the columns mapped onto panel fields. Then the result, and the cause and fix. For a tab inside the Description:
   ```
   3. Strict JSON check (JSON.parse, what the server tries first)
      ✖ Bad control character in string literal at line 6, column 79, in the value of DescriptionEventDetail
          6 | …"On 06-19-23 at 0821 the VMS Lab BioCold Room went→above the acceptable range fo…
                                                                 ^
            TAB (U+0009) inside a value
   ```
   In the excerpts, `→` is a tab, `␍` a carriage return, `␊` a line break, `⍽` a no-break space and `¤` a zero-width character.
4. **Fix the cause** with the table below, and repeat steps 1–3 until the result is ✔.
5. **Keep it as a test**: answers in `dev/fixtures/real/` are checked by `npm test` (step 4 of
   [How to check the Fabric mapping](#how-to-check-the-fabric-mapping)).
6. **Check the panel**: `npm run dev:env` → http://localhost:3000/dev → `Open quality event EVT00017905`. The server console's
   `[mapping]` line shows `"repaired": [...]` when repairs were needed, or `"result": "unparsed"` with the commands from steps 2–3.

| The diagnosis says | Cause | The server | What to do |
|---|---|---|---|
| structuredContent: deepLinkUrl, artifactName: not a record | citation metadata next to the answer | reads the text (before this version it used `structuredContent` and found nothing: **Not found**) | nothing |
| TAB, CARRIAGE RETURN or LINE BREAK inside a value | multi-line Agile text copied into the JSON as it is | repairs it; the line break stays in the value | nothing; optionally tell the data agent to return valid JSON |
| NO-BREAK SPACE, ZERO WIDTH SPACE or BYTE ORDER MARK between the JSON parts | invisible characters | repairs it | nothing |
| backslash before "_" (or `'`, `>`, …) | markdown escaping, for example `Orig\_investn\_due\_date` | repairs it | nothing |
| comma just before } or ] | a trailing comma | repairs it | nothing |
| the whole answer is one JSON string | the JSON encoded twice | decodes it | nothing |
| curly quote “ used as a JSON quote | typographic quotes | can't read it | data agent instructions: "Return JSON with straight double quotes (\") only." |
| single quote, or Python-style None / True / False | a Python dictionary, not JSON | can't read it | "Return valid JSON: double quotes, null, true and false." |
| a comment, or "..." where values were left out | an incomplete record | can't read it | "Return the complete record as valid JSON, without comments." |
| it never closes: … (cut off) | the answer stops partway | can't read it | ask for compact JSON or fewer columns (`FABRIC_QUESTION_TEMPLATE`); check the instructions don't ask for extra text |
| no JSON object, markdown table or Key: value lines | prose only | can't read it | the data agent's instructions, or `FABRIC_QUESTION_TEMPLATE` |
| Number "…" isn't EVT… | another record | **Not found**, by design | the number format: `npm run fabric:check -- --ask "List 5 quality event numbers"` |
| nested one level down / none of the column names match | another JSON structure | **Not found** | the data agent's instructions, or aliases in `COLUMN_INDEX` |

The data agent's instructions are edited in Fabric (data agent → instructions), not in this repository. Wording you can add there:
*"When asked for a quality event, return only one JSON object with straight double quotes, the exact column names asked for, every
value on one line, and no other text."*

## Where the mappings and templates live

### Both paths: the record (`server/schema.mjs`)

| What | Where | Edit when |
|---|---|---|
| Columns: key (= Fabric column), label, section, control type, required, read-only, placeholder, guidance for the model | `FIELDS` (one `f(key, section, label, type, {…})` per column) | a column is added, renamed, moved or made required |
| Drop-down lists | `EVENT_SOURCES`, `WHERE_OCCURRED`, `CLASSIFICATION_LEVELS`, `REGULATORY_PROFILES`, `DISPOSITIONS`, `YES_NO`; `STATUSES` (read-only) | the WKI lists change |
| Panel sections | `SECTIONS` | sections are added, renamed or reordered |
| Columns asked of Fabric, in order | `COLUMNS` (`Number` plus every `FIELDS` key; checked when the server starts) | the data agent's columns change |
| Other spellings of list values | `SYNONYMS`, `YES` / `NO` | a source uses another spelling (`QC Lab`, `Receiving`) |
| Date formats | `parseDate()` (Fabric and model values); `findDate()` in `extract.mjs` (chat text) | a new date format |
| Value rules (numbers, lengths) and required rules | `normalizeValue()`, `missingRequired()`, `NO_MATERIAL` | rules change |

After editing `schema.mjs`, run `npm run tools` (the tool input schemas change), then `npm test`, then re-provision the app package.

### Fabric path

| What | Where | Edit when |
|---|---|---|
| **Question template** | `buildQuestion()` in `server/fabric.mjs`, or `FABRIC_QUESTION_TEMPLATE` in `env/server.env` (`{id}`, `{fields}`) | the data agent needs different wording |
| Column-name aliases | `COLUMN_INDEX` / `alias(…)` lines in `server/fabric.mjs` | the data agent names a column differently |
| Empty markers | `EMPTY` in `server/fabric.mjs` | it writes "missing" another way |
| Answer shapes | `parseDataAgentAnswer()` in `server/fabric.mjs` | it answers in a new shape |
| Not-found wording | `NOT_FOUND_TEXT` in `server/fabric.mjs` | it says "not found" another way |
| EVT number format | `INVESTIGATION_ID_RE` in `server/fabric.mjs`; `findInvestigationId()` in `dev/host.html` | numbers use other characters |
| Tool and argument name | `FABRIC_DATA_AGENT_TOOL`, `FABRIC_QUESTION_ARG` in `env/server.env` | the data agent lists more than one tool |
| Notice text, overlay of saved edits | `loadExisting()` in `server/server.mjs` | wording or precedence changes |
| The data agent's own instructions | **in Fabric** (data agent → instructions), not in this repo | to make it always return the exact JSON |
| Mock answers | `EVENTS` and `answerFor()` in `dev/mock-fabric-data-agent.mjs`; `dev/fixtures/` | to test a new record or answer shape |
| `structuredContent` or text | `interpretAnswer()` in `server/fabric.mjs` | the data agent puts the record in `structuredContent` |
| JSON repairs | `repairJson()` and `REPAIR_LABELS` in `server/fabric.mjs` | another JSON defect with only one possible meaning shows up |
| Diagnosis: checks, wording and suggested fixes | `KINDS` and `FIXES` in `scripts/fabric-diagnose.mjs` | to explain a new cause |
| Saved real answers and pinned values | `dev/fixtures/real/<number>.json` and `<number>.expected.json` (checked by `test/real-answers.test.mjs`) | to keep a regression case |

### Chat path

| What | Where | Edit when |
|---|---|---|
| What the model is told about each field | `model` text (with `label` and `options`) in `FIELDS`, `schema.mjs` → the tool input schema | the model fills a field wrongly |
| Tool descriptions, "never infer" rule, `chatContext` | `TOOLS`, `DONT_INFER`, `CHAT_CONTEXT` in `server/server.mjs` | the model calls the wrong tool, or leaves out details |
| Agent instructions and starters | `appPackage/instruction.txt`, `appPackage/declarativeAgent.json` | the conversation flow changes |
| Extractor rules | `server/extract.mjs`: `classifyEventSource()`, `classifyWhereOccurred()`, `findDate()`, `CONTAINMENT`, `NOT_DESCRIPTION`, `COMMAND`, the lot / item / quantity / site / SBU patterns in `extractFromText()`, `findPerson()` roles | chat text should fill a field the extractor misses |
| Merge rules | `INFERRED_FIELDS`, `APPEND_FIELDS` in `server/server.mjs`; `updateDraft()` in `server/drafts.mjs` | which values may replace which |
| Mock agent and chips | `agentRespond()` and the chip buttons (`data-say`) in `dev/host.html` | to script other test conversations |

After changing tools or `instruction.txt`, run `npm run tools` and re-provision. Copilot reads both from the app package.

### The panel (templates)

| What | Where |
|---|---|
| Page template (HTML, CSS and script) | `server/widget/investigation-panel.html`. Two placeholders are filled when it's served (`readWidget()` in `server/server.mjs`): `<!--__FORM__-->` and `/*__SCHEMA__*/ null` |
| Form controls, one per column by type | `renderFormSections()` / `control()` in `server/form.mjs`. Don't write form fields into the HTML by hand |
| Field list given to the panel's script | `panelSchema()` in `server/form.mjs` |
| Source tags ("From chat", "Fabric", "Saved in app") | `TAGS` in the widget script |
| Banner text | `renderBanner()` in the widget script |
| Prompts the panel sends to Copilot | the Fill from chat button (`fillBtn` handler); Check before Evaluate / Root cause help (`reviewBtn` handler, including its `facts` list) |
| What the panel tells the model | `scheduleContext()` (`ui/update-model-context`) |
| Server settings template | `env/server.env.example` |

### Common changes

Each of these was tried on a copy of the project, and `npm test` passed afterwards.

- **The data agent names a column differently** (for example `WhereOccurred`). Add an alias next to the other `alias(…)` lines in
  `server/fabric.mjs`:
  `alias("WhereOccurred", "WhereEventOccurredEventDetail");`
  Or tell the data agent to use the exact column names.
- **Accept another spelling of a list value** (for example `Plant floor` → Plant). Add it to `SYNONYMS` in `schema.mjs`:
  `EventSource: { plantfloor: "Plant", … }`.
  The key is the value in lower case, without spaces or punctuation.
- **Add a column** (for example `RiskScoreEventClassification`):
  1. Add `f("RiskScoreEventClassification", "classification", "Risk Score", "number")` to `FIELDS`.
  2. Add the name to `COLUMNS`, at the position where your data agent returns it.
  3. Add it, with your data agent's value, to `dev/fixtures/EVT00017905.json` (a test checks that the fixture's keys equal `COLUMNS`).
  4. Run `npm run tools`, then `npm test`, then re-provision.

  The question, the mapping, the panel control, the tool schemas and `fabric:check` all pick it up.
  For chat text without a model, also add a rule to `extract.mjs`.
- **Make a text box a drop-down** (for example Impacted QMS Area). In its `FIELDS` entry, set the type to `"select"` and add
  `options: [ … ]`. Run `fabric:check` first: Fabric values outside the new list become notices.
- **`QC Lab` instead of `QC Labs`**:
  1. Change `WHERE_OCCURRED` and the four `SYNONYMS` that point to `"QC Labs"` in `schema.mjs`.
  2. Change the return value of `classifyWhereOccurred()` in `extract.mjs`.
  3. Change the one mention in `appPackage/instruction.txt`.
  4. Update the tests that expect `QC Labs`, then run `npm run tools`.

## Run it locally

| Command | What it does |
|---|---|
| `npm test` | 55 tests: MCP protocol, tools, drafts, extraction, Fabric client and mapping, answer repairs and diagnosis, your saved answers, mapping log, the panel against a simulated host, the App Service zip and settings files |
| `npm run dev` | server + **mock Copilot host** at http://localhost:3000/dev + **mock Fabric data agent**; `[mapping]` log on |
| `npm run dev:env` | the same, but "Open quality event" reads **your data agent** (settings in `env/server.env`) |
| `npm run start:env` | production mode with `env/server.env`: no `/dev` |
| `npm run fabric:check -- <EVT number>` | asks your data agent for one event and prints the raw answer and what each form field would get |
| `npm run fabric:check:mock -- <EVT number>` | the same against the mock data agent (no settings or sign-in) |
| `npm run fabric:check -- <EVT number> --save` | also keeps the exact MCP result in `dev/fixtures/real/<EVT number>.json` (`--save=<file>` for another path) |
| `npm run fabric:diagnose -- <file> [EVT number]` | step by step, offline: why a saved (or copied) answer does or doesn't map |
| `npm run mock-fabric` | the mock data agent alone on http://localhost:3100/mcp |
| `npm run tools` / `npm run package` | refresh `appPackage/mcp-tools.json` / build the app package zip (`node scripts/package.mjs --env azure-mock` or `azure-real` for the App Service apps) |
| `npm run azure:zip` | `deploy/build/quality-investigations-mcp-app.zip` for `az webapp deploy`, and a check of `deploy/azure/appsettings.*.json` ([DEPLOY-AZURE.md](DEPLOY-AZURE.md)) |
| `npm run azure:smoke -- <https://host> [EVT number]` | checks a hosted server the way Copilot calls it: health, MCP, tools, panel, `/dev` on or off, chat fill, open from the data agent, with a hint when something fails |

At `http://localhost:3000/dev`, type in the chat box or use the numbered chips in order:
**1 Describe an event → 2 Start new quality event → 3 Add details in chat → 4 More details**, then
**Open EVT00017905 / EVT00018112 / EVT00018240 (Fabric)**. A rule-based *mock agent* stands in for the Copilot model there.
The `/dev` routes exist only with `--dev`; never use it in production.

### Mock Copilot host + your real Fabric data agent

| Command | Mock Copilot host at `/dev` | "Open quality event" reads from |
|---|---|---|
| `npm run dev` | yes | mock Fabric data agent (EVT00017905, EVT00018112, EVT00018240) |
| `npm run dev:env` | yes | the data agent in `env/server.env` |
| `npm run start:env` | **no** (production mode) | the data agent in `env/server.env` |

1. In Fabric, **publish** the data agent, then copy **Settings → Model Context Protocol → MCP server URL**.
2. Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) and sign in with an account that can use the
   data agent and read its data sources: `az login`. Add `--tenant <tenant id>` if Fabric isn't in your default tenant.
3. Create the settings file and fill in `FABRIC_DATA_AGENT_MCP_URL`. Keep `FABRIC_AUTH=azcli`, and set `FABRIC_TENANT_ID` if you
   used `--tenant`:
   ```bash
   cp env/server.env.example env/server.env          # Windows: copy env\server.env.example env\server.env
   ```
4. Check the connection and one record, without Copilot or the panel, and compare with the mock
   ([How to check the Fabric mapping](#how-to-check-the-fabric-mapping)):
   ```bash
   npm run fabric:check                              # signs in, connects, shows the data agent's tool
   npm run fabric:check -- EVT00017905               # raw answer + what each form field would get, by section
   npm run fabric:check -- --ask "List 5 quality event numbers"   # see your number format
   ```
5. `npm run dev:env`, open http://localhost:3000/dev and type `Open quality event EVT00017905`, or use the
   **Open a quality event from Fabric…** chip. The note at the top of the page shows which data agent and auth mode are in use.

`obo` can't work locally: the mock host has no signed-in Copilot user, so there is no user token to exchange. The server prints
a warning if you start `dev:env` with it.

| `fabric:check` says | Do this |
|---|---|
| Azure CLI isn't installed / couldn't get a Fabric token | Install az, run `az login` (with `--tenant`), retry. |
| access denied (HTTP 401/403) | Share the data agent with that account (or give it a workspace role) and access to the data sources; check `az account show`. |
| lists no tools / HTTP 404 | Publish the data agent and copy the MCP URL again. |
| no answer within 45 seconds | Set `FABRIC_TIMEOUT_MS=120000`. |
| Not found | The number format differs from your data: use `--ask` to list numbers. |
| isn't a record the panel can read | Read section 4 of the output, then follow [When the panel can't read…](#when-the-panel-cant-read-your-data-agents-answer). |
| ⚠ "…" isn't a drop-down option | Expected for values outside the lists (see `server/schema.mjs`); the panel leaves the field empty and says so. |

**Auth modes** (`FABRIC_AUTH`):
- `obo`: on behalf of the signed-in user. It needs Entra SSO on the plugin, and it's recommended so users only see what they can read.
- `client_credentials`: a service principal. This is what the App Service deployment uses: App Service has no `az login`, and Fabric
  data agents don't support managed identities yet.
- `azcli`: for local testing, with your `az login` account, refreshed automatically.
- `static`: a pasted token from `az account get-access-token --resource https://api.fabric.microsoft.com`. It expires in about an hour.

All settings are in `env/server.env.example`.

## Put it in Microsoft 365 Copilot

1. Host the server over HTTPS with the Fabric settings as environment variables:
   - for development, Dev Tunnels: `devtunnel host -p 3000 --allow-anonymous`;
   - for real use, Azure App Service: [DEPLOY-AZURE.md](DEPLOY-AZURE.md) has the CLI steps, with one app on the mock data agent and one on your
     real data agent (service principal, secret in Key Vault).
2. Set `MCP_SERVER_URL=https://<host>/mcp` in `env/.env.dev`.
3. Provision the app:
   - in VS Code 6.12+, use Agents Toolkit → **Provision**;
   - or run `npm run package` and upload `appPackage/build/appPackage.dev.zip` (Teams → Apps → Manage your apps → Upload a custom app).
4. Go to https://m365.cloud.microsoft/chat → **Quality Investigations-dev**.
   - Type `-developer on` to get the debug card (functions selected and executed, with their responses).
   - Set `QI_LOG_MAPPING=1` on the server to see the `[mapping]` lines.

After changing tool definitions or field descriptions, run `npm run tools` to refresh `appPackage/mcp-tools.json`, then provision again.

## Project layout

| Path | What it is |
|---|---|
| `server/schema.mjs` | **The quality event record**: columns, sections, drop-down lists, value normalisation, validation |
| `server/extract.mjs` | **Chat text → form fields** (the extractor) |
| `server/fabric.mjs` | **Fabric data agent → form fields**: MCP client, Entra tokens, question, answer parser, column mapping |
| `server/server.mjs` | MCP server (Streamable HTTP), tools, merge rules, Fabric lookup and overlay, mapping log |
| `server/drafts.mjs` | Server-side drafts shared by chat and panel (in memory) |
| `server/form.mjs` | Renders the panel's form sections from `schema.mjs` |
| `server/store.mjs` | JSON-file store for events saved in this app (`server/data/quality-events.json`; swap for your system of record) |
| `server/widget/investigation-panel.html` | The MCP App (self-contained HTML/JS/CSS template) |
| `appPackage/` | App manifest, declarative agent, `ai-plugin.json` (v2.4, `RemoteMCPServer`), `instruction.txt`, `mcp-tools.json` |
| `dev/host.html` | Mock Copilot host with chat, chips and the mock agent |
| `dev/mock-fabric-data-agent.mjs`, `dev/fixtures/` | Mock Fabric data agent and your data agent's EVT00017905 record |
| `scripts/fabric-check.mjs` | `npm run fabric:check` / `fabric:check:mock` |
| `scripts/fabric-diagnose.mjs` | `npm run fabric:diagnose`: step-by-step diagnosis of a data agent answer |
| `dev/fixtures/real/` | Answers saved from your data agent with `--save` (checked by `npm test`) |
| `env/server.env.example` | Server settings template |
| `DEPLOY-AZURE.md` | Azure App Service: step-by-step CLI commands, mock and real apps |
| `deploy/azure/appsettings.mock.json`, `appsettings.real.json` | The two App Service settings files (no secrets; the real one points to Key Vault) |
| `env/.env.azure-mock`, `env/.env.azure-real` | App package settings for the two App Service apps (`MCP_SERVER_URL`, name suffix, app id) |
| `scripts/azure-zip.mjs`, `scripts/azure-smoke.mjs`, `scripts/zip.mjs` | `npm run azure:zip`, `npm run azure:smoke`, and the zip writer both packages use |
| `test/` | `npm test` |

## Before production

- **Agile PQM**: Save stores events in this app only. Creating or updating the EVT record in Agile PQM, and moving it to Evaluate,
  needs an Agile integration in `server/store.mjs`. The Fabric data agent is read-only.
- **Authentication**: the plugin uses `auth: None`, which is for development only. Switch to Microsoft Entra SSO.
  - SSO is also what `FABRIC_AUTH=obo` needs, because the server exchanges the user's token for a Fabric token.
  - Validate incoming tokens in `server.mjs`.
- **Drafts** are in memory and expire after 12 hours. Running more than one instance needs a shared store, such as Redis or a table.
  On App Service, keep one instance; a restart or deploy clears open drafts.
- **Polling**: the panel calls `investigation_draft_sync` every 3 s while visible, and stops after 30 minutes idle.
  Tune `QI_PANEL_POLL_MS` if the host throttles view-initiated tool calls; `0` means only on focus and Fill from chat.
- **Copilot specifics to confirm in your tenant**:
  - that the panel may call the app-only `investigation_draft_sync` (it's pinned in `mcp-tools.json` for that reason);
  - that `update_investigation_draft` doesn't ask the user to confirm each update. It is marked read-only because it only changes the unsaved draft.
- **Fabric**: responses from the data agent leave Fabric's compliance boundary when consumed over MCP. Check that's acceptable.
- **Mapping log**: `QI_LOG_MAPPING=1` logs field names only, never values. Leave it off unless you're checking the mapping.
- **Saved answers** in `dev/fixtures/real/` hold your quality data. Keep them out of shared repositories if it's confidential.
- **Store and ids**: `server/store.mjs` and the `LOCAL-EVT-0001` local numbers are placeholders for your system of record.
- The manifest `developer` URLs are Contoso placeholders.

## Appendix: field-by-field mapping

Generated from `server/schema.mjs`, `server/extract.mjs` and your data agent's EVT00017905 record, mapped by `server/fabric.mjs`.
\* required · \*¹ required unless Item Number is `NOMATERIAL`.

- **Filled from chat by**:
  - *model + extractor*: Copilot's model sets it, and the extractor also reads it from the user's words.
  - *model only*: only the model sets it (the mock host leaves it empty).
  - *only if the user states it*: a Quality Representative or Investigation Lead decision (WKI0000232 §7.2–7.4) that the model must not infer.
- **Shown in panel**: *same* means the value is shown as the data agent returned it.

| Fabric column (= field key) | Panel label | Control | Filled from chat by | EVT00017905 answer | Shown in panel |
|---|---|---|---|---|---|
| `Number` | header badge | id (not a form field) | the EVT number the user names | `EVT00017905` | `EVT00017905` |
| **Event** | | | | | |
| `Title` | Title | text box | model + extractor | `Product/Performance/Design-Lab NC…` | same |
| `EventSource` | Event Source * | drop-down: Event Source list (App. 3) | model + extractor | `Plant` | same |
| `WhereEventOccurredEventDetail` | Where Event Occurred * | drop-down: Where Event Occurred list (App. 4) | model + extractor | `QC Lab` | `QC Labs` |
| `ReportingSiteEventDetail` | Reporting Site | text box | model + extractor | `York_1004` | same |
| `SbuEventDetail` | SBU | text box | model + extractor | `HW - VMS` | same |
| `DateEventOccuredEventDetail` | Date Event Occurred | date | model only | `20-JUN-23` | `2023-06-20` |
| `DateOfDiscoveryEventDetail` | Date of Discovery | date | model + extractor | `20-JUN-23` | `2023-06-20` |
| `Originator` | Originator | text box | model + extractor | `Melissa Gladfelter` | same |
| `QualityRepresentative` | Quality Representative | text box | model + extractor | `Ethan Courtney` | same |
| `DescriptionEventDetail` | Description * | text area | model + extractor | `On 06-19-23 at 0821 the VMS Lab B…` | same |
| `ContainmentActionEventDetail` | Containment Action(s) * | text area | model + extractor | `VMS Manager and Maintenance team …` | same |
| `BrandsEventDetail` | Brands | text box | model + extractor | — | — |
| `OtherPotentiallyImpactedPlantsEventDetail` | Other Potentially Impacted Plants | text box | model only | — | — |
| **Affected items** | | | | | |
| `ItemNumberAffectedItems` | Item Number * | text box | model + extractor | — | — |
| `LotNumberAffectedItems` | Lot Number *¹ | text box | model + extractor | — | — |
| `ItemDescriptionAffectedItems` | Item Description | text box | model + extractor | — | — |
| `ItemTypeAffectedItems` | Item Type | text box | model only | — | — |
| `QuantityOfImpactedMaterialAffectedItems` | Quantity of Impacted Material | text box | model + extractor | — | — |
| `DispositionAffectedItems` | Disposition | drop-down: Disposition list (App. 9) | model, only if the user states it | — | — |
| `SupplierCms` | Supplier / CMS | text box | model only | — | — |
| **Classification** | | | | | |
| `ClassificationLevelEventClassification` | Classification Level | drop-down: Classification levels (§7.2.2) | model, only if the user states it | `Annotation` | same |
| `ImpactedQmsAreaEventClassification` | Impacted QMS Area | text box | model only | `Laboratory Controls` | same |
| `RegulatoryProfileEventClassification` | Regulatory Profile | drop-down: Regulatory Profile list (App. 8) | model only | `Dietary Supplement` | same |
| `RegulatoryImpactEventClassification` | Regulatory Impact | text box | model only | `2` | same |
| `BusinessImpactEventClassification` | Business Impact | text box | model only | `A` | same |
| `ConsumerCustomerImpactEventClassification` | Consumer / Customer Impact | text box | model only | `A` | same |
| `InternalProcessImpactEventClassification` | Internal Process Impact | text box | model only | `A` | same |
| `CostOfPoorQualityEventClassification` | Cost of Poor Quality | number | model only | `65.5` | same |
| `BusinessImpactRationaleEventClassification` | Business Impact Rationale | text area | model only | `No rework; scrap; or downtime due…` | same |
| `AssociatedCaPaEventClassification` | Associated CAPA | drop-down: Yes / No | model, only if the user states it | `No` | same |
| `AdditionalApprovalRequiredEventClassification` | Additional Approval Required | drop-down: Yes / No | model only | `No` | same |
| `Impact_to_qms` | Impact to QMS | text box | model only | — | — |
| **Investigation and correction** | | | | | |
| `InvestigationLeadEventClassification` | Investigation Lead | text box | model + extractor | `Melissa Gladfelter` | same |
| `Investigating_site` | Investigating Site | text box | model only | `York_1004` | same |
| `InvestigationStartDate` | Investigation Start Date | date | model only | `28-JUN-23` | `2023-06-28` |
| `InvestigationEndDate` | Investigation End Date | date | model only | `31-JUL-23` | `2023-07-31` |
| `InvestigationDueDateEventClassification` | Investigation Due Date | date | model only | `03-AUG-23` | `2023-08-03` |
| `Causes` | Causes | text box | model, only if the user states it | `Environment` | same |
| `CorrectionEventClassification` | Correction | text area | model, only if the user states it | `Walton closed one of the chillers.` | same |
| **Record history** | | | | | |
| `Status` | Status | read-only | no (Agile workflow) | `Closed` | same |
| `DateOriginated` | Date Originated | read-only date | no (Agile workflow) | `20-JUN-23` | `2023-06-20` |
| `DateSubmitted` | Date Submitted | read-only date | no (Agile workflow) | `28-JUN-23` | `2023-06-28` |
| `DateReleased` | Date Released | read-only date | no (Agile workflow) | `02-AUG-23` | `2023-08-02` |
| `Approval_date` | Approval Date | read-only date | no (Agile workflow) | `02-AUG-23` | `2023-08-02` |
| `Additional_approval_date` | Additional Approval Date | read-only date | no (Agile workflow) | `02-AUG-23` | `2023-08-02` |
| `Action_date` | Action Date | read-only date | no (Agile workflow) | `02-AUG-23` | `2023-08-02` |
| `FinalCompleteDate` | Final Complete Date | read-only date-time | no (Agile workflow) | `02-AUG-2023 00:08:26` | `2023-08-02 00:08:26` |
| `Orig_investn_due_date` | Original Investigation Due Date | read-only date | no (Agile workflow) | `03-AUG-23` | `2023-08-03` |
| `Num_of_extns` | Number of Extensions | read-only number | no (Agile workflow) | `0` | same |
| `Last_extn_approval_date` | Last Extension Approval Date | read-only date | no (Agile workflow) | — | — |
