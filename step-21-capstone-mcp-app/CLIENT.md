# Client validation: Stockroom Inventory

The client is played by **_(name, or "a classmate")_**, as the owner of **_(business: e.g. a grocery distributor in Lahore with one shop and one warehouse, 4 staff)_**. Real people's private details stay out of this public file: no surnames, phone numbers or addresses.

## 1. Discovery notes (30-minute interview, _(date)_)

_(Write what the client actually said, in short bullets. The questions below are a guide; ask follow-ups.)_

**How they track stock today**
- What do you use today: a register, Excel, an app, memory? Who updates it, and when?
- How do you know something is running out? What happens when a fast seller runs out?
- How often do you count stock? How long does it take? Do counts match the records?

**How they buy**
- How do you place orders with suppliers: phone, WhatsApp, a visit? Who decides, and who approves?
- How do you know an order was delivered in full? What happens when it's late or short?
- Has anything ever been ordered twice, or not at all?

**People and tools**
- Who would use the app: you, the stockroom staff, the accountant? Do they already use ChatGPT or Claude, and on what (phone, laptop)?
- What must staff NOT be able to do (approve purchases, see costs, change prices)?

**Money**
- What does a stock-out of your best product cost you in a week?
- What do you pay today for software or a clerk to manage stock?

Notes:
- _(…)_

## 2. Proposal (one page)

**The problem:** _(one or two sentences in the client's words from the interview)_

**What Stockroom Inventory does for you**
- Your staff ask in plain words, in ChatGPT or Claude ("what are we low on?", "we sold 3 packs of basmati"), and the stock table, reorder form, purchase-order card or dashboard appears.
- Stock is updated by sales, counts, transfers and deliveries, with a full history nobody can rewrite.
- What's low is turned into purchase orders in one step, grouped by supplier; staff can also build an order over several messages while walking the shelves.
- Every purchase order needs a manager's approval; the manager is reminded, and an order nobody approves expires. Approved orders are followed until they arrive, and late deliveries show up on the dashboard.
- Staff and managers have different rights; your data is never visible to any other business on the service.

**In scope:** products, suppliers, two stock locations, sales, counts, adjustments, transfers, purchase orders with approval and delivery follow-up, a dashboard, onboarding of your catalogue and opening stock, training for your staff.

**Out of scope (for now):** emailing orders to suppliers (orders are marked as sent; you send them as you do today), invoicing and payments, barcodes, expiry dates and batches, multiple currencies, your accounting software.

**Timeline:** set up within _(3)_ working days of receiving your product and supplier list.

## 3. Price

| | |
| --- | --- |
| Monthly subscription | **PKR 9,999 a month** per company, up to 10 people |
| One-time setup | **PKR 25,000**: loading products and suppliers, the opening stock count, connecting each person's AI app, a training session |
| What it costs Stockroom to run | Cloudflare Workers Paid $5 a month for the whole service, plus a few cents a month of usage per company; the database is free up to its limits (a paid plan of about $19 a month once there are several clients). The AI itself is the client's own ChatGPT or Claude plan. |

_(Write how the client reacted to the price, and any change you agreed.)_

## 4. Live demo (_(date)_) and feedback

_(Show the 3-minute demo from NOTES.md with the client's own kind of products, then let them try. Write their feedback in their words: what they liked, what confused them, what they asked for.)_

- _(…)_

## 5. Acceptance tests (in the client's words)

_(Write five tests WITH the client, in their words, before they try the app; then mark each one after they try it.)_

| # | The client's test | Result |
| --- | --- | --- |
| 1 | _(e.g. "When I ask what's running low, I see it straight away, worst first.")_ | ☐ passed / ☐ failed |
| 2 | _(e.g. "My stockroom boy can't approve an order, only I can.")_ | ☐ passed / ☐ failed |
| 3 | _(e.g. "I can make the week's order for Indus Oils in under a minute.")_ | ☐ passed / ☐ failed |
| 4 | _(e.g. "When the delivery comes, the stock goes up and the order closes.")_ | ☐ passed / ☐ failed |
| 5 | _(e.g. "Another shop using this can never see my suppliers or costs.")_ | ☐ passed / ☐ failed |

**Outcome:** _(would they use it / pay for it; what you'd change first)_
