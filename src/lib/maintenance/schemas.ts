import { z } from "zod";

import { MAINTENANCE_ROLES } from "./actor";

// Shared request fields for the maintenance routes.

export const staffFields = {
  roles: z.array(z.enum(MAINTENANCE_ROLES)).min(1).max(MAINTENANCE_ROLES.length),
  scope_site_ids: z.array(z.string().uuid()).max(200),
  trade_ids: z.array(z.string().uuid()).max(50),
  skills: z.array(z.string().trim().min(1).max(60)).max(30),
  certifications: z
    .array(
      z
        .object({
          name: z.string().trim().min(1).max(100),
          expires_on: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .nullable(),
        })
        .strict(),
    )
    .max(20),
  backup_employee_id: z.string().uuid().nullable(),
  notes: z.string().max(1000).nullable(),
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Editable asset fields (tag, name and location are handled separately). */
export const assetFields = {
  category_id: z.string().uuid().nullable().optional(),
  manufacturer: z.string().trim().max(120).nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  serial_no: z.string().trim().max(120).nullable().optional(),
  purchase_date: isoDate.nullable().optional(),
  install_date: isoDate.nullable().optional(),
  warranty_ends_on: isoDate.nullable().optional(),
  criticality: z.enum(["low", "medium", "high", "critical"]).optional(),
  notes: z.string().max(2000).nullable().optional(),
};

export const reasonField = z.string().trim().min(1).max(1000);
