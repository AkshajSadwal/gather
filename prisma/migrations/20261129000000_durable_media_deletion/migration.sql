CREATE TABLE "MediaDeletion" (
    "reference" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaDeletion_pkey" PRIMARY KEY ("reference")
);
CREATE INDEX "MediaDeletion_retryAt_idx" ON "MediaDeletion"("retryAt");
