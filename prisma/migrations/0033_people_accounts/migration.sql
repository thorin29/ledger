-- Someone else's account, money moved with them, and what they pay regularly.
ALTER TABLE "BankAccount" ADD COLUMN "ownerId" TEXT;
ALTER TABLE "BankAccount" ADD CONSTRAINT "BankAccount_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BankTransaction" ADD COLUMN "personId" TEXT;
ALTER TABLE "BankTransaction" ADD CONSTRAINT "BankTransaction_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Category"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "BankTransaction_personId_idx" ON "BankTransaction"("personId");
CREATE TABLE "RegularPayment" (
    "id" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "categoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RegularPayment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RegularPayment_personId_idx" ON "RegularPayment"("personId");
ALTER TABLE "RegularPayment" ADD CONSTRAINT "RegularPayment_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RegularPayment" ADD CONSTRAINT "RegularPayment_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
