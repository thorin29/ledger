-- Money set aside for something, spent from its own category.
ALTER TABLE "Category" ADD COLUMN "setAside" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "SetAside" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "categoryId" TEXT NOT NULL,
    "sourceTxnId" TEXT,
    "startedOn" DATE NOT NULL,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SetAside_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "SetAside" ADD CONSTRAINT "SetAside_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
