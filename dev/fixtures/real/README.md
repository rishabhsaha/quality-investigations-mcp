# Answers saved from your Fabric data agent

`npm run fabric:check -- <EVT number> --save` writes the exact MCP result your data agent returned to this folder as
`<EVT number>.json` (text blocks byte for byte, invisible characters included, plus `structuredContent`).

- `npm run fabric:diagnose -- dev/fixtures/real/<EVT number>.json` explains, step by step, how that answer maps onto the
  side panel, or why it doesn't. No connection or sign-in needed.
- `npm test` runs `test/real-answers.test.mjs`, which checks that every answer here maps. Add
  `<EVT number>.expected.json` with panel values (for example `{ "WhereEventOccurredEventDetail": "QC Labs" }`) to pin them.

These files hold your quality data. Keep them out of shared repositories if it's confidential.
