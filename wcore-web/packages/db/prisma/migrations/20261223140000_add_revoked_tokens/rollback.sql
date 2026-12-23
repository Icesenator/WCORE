-- Rollback manuel de 20261223140000_add_revoked_tokens (Prisma n'execute pas ce fichier).
-- Remettre d'abord en ligne une version de l'API qui n'utilise pas cette table.
DROP TABLE IF EXISTS "revoked_tokens";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261223140000_add_revoked_tokens';
