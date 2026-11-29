-- migrate:up
ALTER TYPE "run_source" ADD VALUE IF NOT EXISTS 'taproot';

-- migrate:down
-- ENUM values cannot be safely removed in PostgreSQL; 'taproot' stays on rollback.
