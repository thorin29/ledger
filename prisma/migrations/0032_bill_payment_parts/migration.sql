-- A bill payment made of several same-day charges: the charges besides the linked one.
ALTER TABLE "ActualEntry" ADD COLUMN "partIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
