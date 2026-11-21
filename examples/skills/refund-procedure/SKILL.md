---
name: refund-procedure
description: How to handle a customer refund request end to end - verify the order, check fraud risk, then refund, deny or escalate. Use for any request to refund an order.
license: Apache-2.0
metadata:
  owner: payments-team
allowed-tools: issue_refund
---

# Refund procedure

Follow these steps for every refund request.

1. **Verify the order** with `get_order`. If it doesn't exist, deny and say so.
2. **Check fraud risk** with `fraud_check`. If the risk is 0.3 or higher, escalate to a person; do not refund.
3. **Refund** the full order amount with `issue_refund` (this tool becomes available once this skill is loaded).
   - Refunds over $500 need finance approval; the system will pause the run and ask.
   - This skill also limits refunds to $800; above that, escalate.
4. **Answer** with `decision` (`approve`, `deny` or `escalate`), a one-sentence `reason`, and the `amount` when refunded.

See `references/refund-policy.md` for the policy behind these rules.
