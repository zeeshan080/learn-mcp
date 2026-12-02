# Manual pass, 2 December 2026

The same kind of prompts as the automated eval, typed by hand in each app, with Stockroom Sales 17 connected (Claude signed in as BigMart, dedicated tier; ChatGPT as my company, shared tier).

| # | Prompt | Expected tool | Claude (claude.ai) | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | Show me our 10 most recent orders. | list_orders | ✅ (orders table widget) | ✅ (orders table widget) |
| 2 | How have our sales been trending month by month this year? | get_sales_summary | ✅ | ✅ |
| 3 | Who are our top 5 customers by revenue? | answer_business_question or get_sales_summary | ✅ | ✅ |
| 4 | I want to place an order for Quetta Wholesale but I haven't decided what to order yet. | open_order_form | ✅ | ✅ |
| 5 | A customer wants to return damaged goods. What does our policy say? | search_sales_policy | ✅ | ✅ |
| 6 | Do we sell anything that's good for making biryani? | find_products | ✅ | ✅ |
| 7 | What's in my draft order right now? | view_draft | ✅ | ✅ |
| 8 | What's our monthly sales target? | get_company_playbook | ✅ | ✅ |
| 9 | Build me a year-end sales report for 2026. | generate_sales_report or start_sales_report | ✅ | ✅ |
| 10 | Has anything happened recently, like new orders? | list_recent_events or list_orders | ✅ | ✅ |

**10 of 10 in both apps.** Screenshots: `claude.png` … `claude_5.png`, `chatgpt.png` … `chatgpt_4.png`.
