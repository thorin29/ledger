-- Income left out of cash figures until it lands.
ALTER TABLE "LineItem" ADD COLUMN "waitForDeposit" BOOLEAN NOT NULL DEFAULT false;
