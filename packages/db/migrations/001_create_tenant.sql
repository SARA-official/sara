-- Migration: 001_create_tenant.sql
-- Description: Create tenant table for multi-tenancy support
-- Created: 2025-01-28

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Create tenant table
CREATE TABLE IF NOT EXISTS tenant (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(255) UNIQUE NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Create index on name for faster lookups
CREATE INDEX idx_tenant_name ON tenant(name);

-- Create index on status for filtering
CREATE INDEX idx_tenant_status ON tenant(status);

-- Add comment
COMMENT ON TABLE tenant IS 'Multi-tenant organization support';
COMMENT ON COLUMN tenant.status IS 'Tenant status: active, suspended, cancelled';
