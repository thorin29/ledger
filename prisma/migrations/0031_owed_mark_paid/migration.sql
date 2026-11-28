-- Charges marked paid without a payment back (cash, or settled another way).
ALTER TABLE "OwedLink" ALTER COLUMN "paybackId" DROP NOT NULL;
ALTER TABLE "OwedLink" ADD COLUMN "settleId" TEXT;
ALTER TABLE "OwedLink" ADD COLUMN "note" TEXT;
CREATE INDEX "OwedLink_settleId_idx" ON "OwedLink"("settleId");
