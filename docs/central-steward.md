# One central steward across devices

A remote device's Steward panel reads and writes the central `main` conversation. The central SQLite ledger owns message IDs, history, native conversation bindings and task results. The remote device never creates a substitute conversation after a connection failure. Browser authentication stays native to DSH.

The existing authenticated node carrier exposes one optional `steward` operation. Grant it explicitly with the `steward:main` capability to a device whose local authenticated owner may use the central personal conversation. Ordinary executor access does not grant conversation access. The bridge permits bounded conversation reads, text sends and related read products. It rejects another conversation and global configuration methods. Configure `centralMode: remote` and the coordinator connection on a remote device. The central host uses `centralMode: host` and the same existing authority database. The first increment uses the existing node carrier while official Host-to-Host RPC reuse remains unverified.

The remote panel supports text conversation and task dispatch. Attachments and advanced conversation configuration remain in the central Web UI. Its response contains the central authority and message IDs. Read polling receipts expire after one minute on both sides. Business sends and recovery decisions retain small durable command receipts, then fetch the current conversation through a short-lived read. Paging keeps full message bodies and known-message updates while reducing the number of messages to fit the carrier budget. A single unusually large response may still fail explicitly and remains stored centrally.

The bridge stamps each incoming device message with its authenticated node ID. The current canonical request supplies a device preference to dispatch. Explicit routes, workspaces, capabilities, availability and capacity continue to determine eligibility. The source preference only breaks a tie between otherwise equal routes. A worker creates the actual native session on its own Host and returns its result to the original central conversation.

## Feishu owner private chat

An optional `stewardImBindings` task-plugin setting binds an existing admitted private chat using all three fields `sourceId`, `userId` and `chatId`. Use the exact official IM source, sender ID and platform chat ID. Keep the underlying IM source admission restricted and writable. No binding is enabled by default.

A bound owner private chat sends ordinary text to central `main`. `/history` reads recent central messages. Other slash commands are consumed with guidance so that commands such as `/clear` cannot reset an unrelated native dispatcher session. Unbound users, other chats, groups, self-messages and nonwritable sources retain their existing routing. Replies go only to the incoming bound chat through official `event.reply`, with deterministic publication IDs. Nothing broadcasts the central history to other IM sources. Media upload and historic IM transcript backfill are outside this increment.

The binding is optional and uses the official `im/message` waterfall. Register it after the IM command bundle so its `prepend` listener owns the bound chat before the old command dispatcher. In a standard Web profile, the task bundle follows the built-in IM bundle. The regression suite verifies the same ordering against the actual Cordis waterfall. The temporary one-time binding helper is documented separately under `scripts/ops/feishu-owner-binding.md`.

## Verification

`tests/dsh/steward-central-native.test.mjs` verifies shared IDs and context, authenticated origin, command retries, disconnected reads and denied grants. `tests/dsh/steward-task-return-native.test.mjs` covers the signed central bridge, real native worker sessions, task return and duplicate polling. `packages/task-system/test/steward-im.test.mjs` checks private-chat routing, independent users, commands and offline behavior. `tests/ci/browser-central-steward.mjs` exercises the official Web RPC boundary and the remote panel. Model responses are controlled fixtures. Actual device and IM acceptance results belong to the deployment receipt.
