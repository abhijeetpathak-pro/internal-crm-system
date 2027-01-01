-- Migration v10: Add manual urgent flag to crm_requirements
ALTER TABLE crm_requirements
  ADD COLUMN is_urgent TINYINT(1) NOT NULL DEFAULT 0 AFTER is_shared;
