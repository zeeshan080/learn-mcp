# Changelog

Every production release of Stockroom Inventory. Newest first. Versions follow semver (see RELEASE.md).

## Unreleased

## 1.0.0 (2026-12-03)

First release of Stockroom Inventory (step 21, the capstone), built on the foundations of Stockroom Sales (steps 1 to 20).

- Products, suppliers, two stock locations, append-only stock movements (sales, counts, adjustments, transfers, receipts) and purchase orders, in a 3NF schema under forced row-level security.
- 27 tools for a stockroom worker and a manager, with strict inputs, annotations, recoverable errors and confirmations before anything destructive.
- Four screens chosen from intent: stock table, reorder form, purchase-order card, inventory dashboard.
- Extra: a purchase-order approval Workflow (reminders, expiry after three, sending, delivery follow-up, the approver's role re-checked before sending).
- Extra: a purchase-order draft built over several messages, per user, in a Durable Object, safe against double submits.
- Staging and production with CI, a gradual release with automatic rollback, evals (25 prompts) and a cross-tenant check on staging.
