-- Quote requests retired.
--
-- Buyers order from the catalogue at the price shown (fixed-price orders, migration
-- 20261114130000), so the request → supplier quotation → Propanet quote chain is gone:
-- its routes, screens, background job and sweeps were removed with this release.
--
-- The tables stay. Orders placed from an accepted quote keep their link to it
-- (orders.rfq_id / buyer_quote_id) and their history reads the same. What is closed
-- here is only what was still in flight and would otherwise wait for a step that no
-- longer exists:
--   * a request still in draft, open or quoted  → CANCELLED
--   * a supplier quotation in draft or in front of Propanet → WITHDRAWN
--   * Propanet's quote in draft or in front of the buyer   → WITHDRAWN
--   * a queued or running `rfq.route` job → FAILED, with the reason, so the staff
--     console shows why and the purge removes it in time.
--
-- No schema change. Safe to re-run: every statement matches only rows still open.

UPDATE "rfqs"
SET "status" = 'CANCELLED', "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('DRAFT', 'OPEN', 'QUOTED');

UPDATE "quotations"
SET "status" = 'WITHDRAWN', "decided_at" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('DRAFT', 'SUBMITTED');

UPDATE "buyer_quotes"
SET "status" = 'WITHDRAWN', "decided_at" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('DRAFT', 'SENT');

UPDATE "pending_work"
SET "status" = 'FAILED',
    "last_error" = 'Quote requests were retired; this job no longer runs.',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "kind" = 'rfq.route' AND "status" IN ('PENDING', 'RUNNING');
