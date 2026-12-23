-- Jetons de session retires (identifiant du jeton ou de la connexion), gardes jusqu'a leur expiration.
-- Aucun jeton ni secret : seulement des identifiants aleatoires. Migration additive : aucune table
-- existante modifiee. Rollback : voir rollback.sql dans ce dossier.
CREATE TABLE "revoked_tokens" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "revoked_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "revoked_tokens_expiresAt_idx" ON "revoked_tokens"("expiresAt");
