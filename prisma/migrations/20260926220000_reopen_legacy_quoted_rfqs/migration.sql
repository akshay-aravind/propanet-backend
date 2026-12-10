-- Requests that were QUOTED under the old model — a supplier's quotation sent
-- straight to the buyer — carry no quote from Propanet. In the merchant-of-record
-- model QUOTED means "Propanet has sent the buyer a quote", so such a request showed
-- the buyer "Quote received" with nothing to accept, and stayed out of Propanet's
-- "awaiting a quote" queue (which looks for OPEN requests).
--
-- Put them back to OPEN. Their supplier quotations stay SUBMITTED: that is exactly
-- "in front of Propanet", ready to price a quote from. Safe to re-run — a request
-- Propanet has quoted keeps its SENT quote and is left alone.
UPDATE "rfqs" r
SET "status" = 'OPEN', "updatedAt" = now()
WHERE r."status" = 'QUOTED'
  AND NOT EXISTS (
    SELECT 1 FROM "buyer_quotes" q
    WHERE q."rfq_id" = r."id" AND q."status" = 'SENT'
  );
