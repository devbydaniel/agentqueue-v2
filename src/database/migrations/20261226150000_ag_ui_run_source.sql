-- migrate:up
ALTER TYPE "run_source" ADD VALUE IF NOT EXISTS 'ag-ui';

-- migrate:down
-- ENUM values cannot be safely removed in PostgreSQL; 'ag-ui' stays on rollback.
