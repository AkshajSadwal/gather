CREATE TABLE "GoogleDeletionIntent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sessionBinding" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "verifier" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    CONSTRAINT "GoogleDeletionIntent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "GoogleDeletionIntent_userId_sessionBinding_key" ON "GoogleDeletionIntent"("userId", "sessionBinding");
CREATE INDEX "GoogleDeletionIntent_expiresAt_idx" ON "GoogleDeletionIntent"("expiresAt");
ALTER TABLE "GoogleDeletionIntent" ADD CONSTRAINT "GoogleDeletionIntent_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
