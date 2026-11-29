// =====================================================
// The database's types
// =====================================================
// Written by hand to match supabase/migrations. The core tables are this
// product's own; the cmms_* tables and functions are the same text as in the
// HR system this product was copied from.

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type CompanyStatus = "active" | "suspended" | "cancelled";
export type EmployeeStatus = "active" | "inactive" | "terminated";
/** What a sign-in is in its company (lib/auth/types has the runtime list). */
export type CompanyRole = "company_admin" | "admin" | "employee";

export type Database = {
  public: {
    Tables: {
      // ── Core (20261101000001_core.sql) ──────────────────────────────────
      companies: {
        Row: {
          id: string;
          name: string;
          status: CompanyStatus;
          /** IANA name. */
          timezone: string;
          /** ISO 4217. */
          currency: string;
          settings: Json;
          logo_url: string | null;
          created_at: string;
          updated_at: string;
          deleted_at: string | null;
        };
        Insert: {
          id?: string;
          name: string;
          status?: CompanyStatus;
          timezone?: string;
          currency: string;
          settings?: Json;
          logo_url?: string | null;
          deleted_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["companies"]["Insert"]>;
        Relationships: [];
      };
      employees: {
        Row: {
          id: string;
          company_id: string;
          employee_code: string;
          first_name: string;
          father_name: string | null;
          grandfather_name: string | null;
          last_name: string;
          email: string | null;
          phone: string | null;
          status: EmployeeStatus;
          hire_date: string;
          termination_date: string | null;
          /** Always false here; written only by the shared account-creation function. */
          tracks_attendance: boolean;
          /** Always false here; written only by the shared account-creation function. */
          requires_daily_report: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          /** Generated when left out. */
          employee_code?: string | null;
          first_name: string;
          father_name?: string | null;
          grandfather_name?: string | null;
          last_name: string;
          email?: string | null;
          phone?: string | null;
          status?: EmployeeStatus;
          hire_date?: string;
          termination_date?: string | null;
        };
        Update: Partial<Omit<Database["public"]["Tables"]["employees"]["Insert"], "company_id">>;
        Relationships: [];
      };
      profiles: {
        Row: {
          /** auth.users.id */
          id: string;
          company_id: string | null;
          employee_id: string | null;
          role: CompanyRole;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          company_id?: string | null;
          employee_id?: string | null;
          role?: CompanyRole;
        };
        Update: Partial<Omit<Database["public"]["Tables"]["profiles"]["Insert"], "id">>;
        Relationships: [];
      };
      system_owners: {
        Row: { user_id: string; created_at: string };
        Insert: { user_id: string };
        Update: never;
        Relationships: [];
      };
      // ── Maintenance (the cmms_* migrations) ─────────────────────────────
      cmms_asset_categories: {
        Row: {
          id: string;
          company_id: string;
          name: string;
          default_trade_id: string | null;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          name: string;
          default_trade_id?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_asset_categories"]["Insert"]>;
        Relationships: [];
      };
      cmms_asset_downtime_logs: {
        Row: {
          id: string;
          company_id: string;
          asset_id: string;
          work_order_id: string | null;
          kind: string;
          source: string;
          started_at: string;
          ended_at: string | null;
          reason: string | null;
          opened_by: string | null;
          closed_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          asset_id: string;
          work_order_id?: string | null;
          kind: string;
          source: string;
          started_at?: string;
          ended_at?: string | null;
          reason?: string | null;
          opened_by?: string | null;
          closed_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_asset_downtime_logs"]["Insert"]>;
        Relationships: [];
      };
      cmms_asset_location_history: {
        Row: {
          id: string;
          company_id: string;
          asset_id: string;
          from_location_id: string | null;
          to_location_id: string;
          moved_at: string;
          moved_by: string | null;
          reason: string | null;
        };
        Insert: {
          id?: string;
          company_id: string;
          asset_id: string;
          from_location_id?: string | null;
          to_location_id: string;
          moved_at?: string;
          moved_by?: string | null;
          reason?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_asset_location_history"]["Insert"]>;
        Relationships: [];
      };
      cmms_assets: {
        Row: {
          id: string;
          company_id: string;
          asset_tag: string;
          name: string;
          category_id: string | null;
          location_id: string;
          site_id: string;
          manufacturer: string | null;
          model: string | null;
          serial_no: string | null;
          purchase_date: string | null;
          install_date: string | null;
          warranty_ends_on: string | null;
          criticality: string;
          operational_status: string;
          retired_at: string | null;
          cumulative_cost: number;
          notes: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          asset_tag: string;
          name: string;
          category_id?: string | null;
          location_id: string;
          site_id?: string;
          manufacturer?: string | null;
          model?: string | null;
          serial_no?: string | null;
          purchase_date?: string | null;
          install_date?: string | null;
          warranty_ends_on?: string | null;
          criticality?: string;
          operational_status?: string;
          retired_at?: string | null;
          cumulative_cost?: number;
          notes?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_assets"]["Insert"]>;
        Relationships: [];
      };
      cmms_attachments: {
        Row: {
          id: string;
          company_id: string;
          request_id: string | null;
          work_order_id: string | null;
          cycle_no: number | null;
          cost_id: string | null;
          storage_path: string;
          kind: string;
          tag: string;
          mime_type: string;
          size_bytes: number;
          uploaded_by: string | null;
          uploaded_by_employee_id: string | null;
          is_public_upload: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          request_id?: string | null;
          work_order_id?: string | null;
          cycle_no?: number | null;
          cost_id?: string | null;
          storage_path: string;
          kind: string;
          tag?: string;
          mime_type: string;
          size_bytes: number;
          uploaded_by?: string | null;
          uploaded_by_employee_id?: string | null;
          is_public_upload?: boolean;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_attachments"]["Insert"]>;
        Relationships: [];
      };
      cmms_audit_logs: {
        Row: {
          id: number;
          company_id: string;
          entity_type: string;
          entity_id: string | null;
          work_order_id: string | null;
          action: string;
          actor_user_id: string | null;
          actor_employee_id: string | null;
          reason: string | null;
          before: Json | null;
          after: Json | null;
          idempotency_key: string | null;
          created_at: string;
        };
        Insert: {
          company_id: string;
          entity_type: string;
          entity_id?: string | null;
          work_order_id?: string | null;
          action: string;
          actor_user_id?: string | null;
          actor_employee_id?: string | null;
          reason?: string | null;
          before?: Json | null;
          after?: Json | null;
          idempotency_key?: string | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_audit_logs"]["Insert"]>;
        Relationships: [];
      };
      cmms_checklist_templates: {
        Row: {
          id: string;
          company_id: string;
          name: string;
          category_id: string | null;
          items: Json;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          name: string;
          category_id?: string | null;
          items?: Json;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_checklist_templates"]["Insert"]>;
        Relationships: [];
      };
      cmms_comments: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          author_user_id: string | null;
          author_employee_id: string | null;
          body: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          author_user_id?: string | null;
          author_employee_id?: string | null;
          body: string;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_comments"]["Insert"]>;
        Relationships: [];
      };
      cmms_counters: {
        Row: {
          company_id: string;
          kind: string;
          last_value: number;
        };
        Insert: {
          company_id: string;
          kind: string;
          last_value?: number;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_counters"]["Insert"]>;
        Relationships: [];
      };
      // 20261127000001_cmms_1b_sla_events.sql — written by the database only.
      cmms_events: {
        Row: {
          id: number;
          company_id: string;
          event_type: string;
          work_order_id: string | null;
          assignment_id: string | null;
          employee_id: string | null;
          actor_user_id: string | null;
          payload: Json;
          dedupe_key: string | null;
          created_at: string;
          deliver_after: string;
          delivered_at: string | null;
          cancelled_at: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      cmms_hold_reasons: {
        Row: {
          id: string;
          company_id: string;
          code: string;
          name: string;
          pauses_sla: boolean;
          requires_approval: boolean;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          code: string;
          name: string;
          pauses_sla?: boolean;
          requires_approval?: boolean;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_hold_reasons"]["Insert"]>;
        Relationships: [];
      };
      cmms_idempotency_keys: {
        Row: {
          company_id: string;
          idempotency_key: string;
          operation: string;
          actor_user_id: string | null;
          result: Json | null;
          created_at: string;
        };
        Insert: {
          company_id: string;
          idempotency_key: string;
          operation: string;
          actor_user_id?: string | null;
          result?: Json | null;
          created_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_idempotency_keys"]["Insert"]>;
        Relationships: [];
      };
      cmms_locations: {
        Row: {
          id: string;
          company_id: string;
          parent_id: string | null;
          site_id: string;
          level: string;
          code: string | null;
          name: string;
          description: string | null;
          is_active: boolean;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          parent_id?: string | null;
          site_id?: string;
          level: string;
          code?: string | null;
          name: string;
          description?: string | null;
          is_active?: boolean;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_locations"]["Insert"]>;
        Relationships: [];
      };
      cmms_public_rate_limits: {
        Row: {
          bucket: string;
          window_start: string;
          hits: number;
        };
        Insert: {
          bucket: string;
          window_start: string;
          hits?: number;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_public_rate_limits"]["Insert"]>;
        Relationships: [];
      };
      cmms_qr_codes: {
        Row: {
          id: string;
          company_id: string;
          qr_token: string;
          location_id: string | null;
          asset_id: string | null;
          site_id: string;
          is_active: boolean;
          rotated_from_id: string | null;
          deactivated_at: string | null;
          deactivated_by: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          qr_token?: string;
          location_id?: string | null;
          asset_id?: string | null;
          site_id?: string;
          is_active?: boolean;
          rotated_from_id?: string | null;
          deactivated_at?: string | null;
          deactivated_by?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_qr_codes"]["Insert"]>;
        Relationships: [];
      };
      cmms_request_work_orders: {
        Row: {
          company_id: string;
          request_id: string;
          work_order_id: string;
          relation_role: string;
          linked_at: string;
          linked_by: string | null;
        };
        Insert: {
          company_id: string;
          request_id: string;
          work_order_id: string;
          relation_role: string;
          linked_at?: string;
          linked_by?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_request_work_orders"]["Insert"]>;
        Relationships: [];
      };
      cmms_requests: {
        Row: {
          id: string;
          company_id: string;
          request_no: number;
          source: string;
          qr_code_id: string | null;
          location_id: string;
          asset_id: string | null;
          site_id: string;
          description: string | null;
          perceived_severity: string;
          trade_id: string | null;
          reporter_employee_id: string | null;
          reporter_name: string | null;
          reporter_phone: string | null;
          submitter_fingerprint: string | null;
          tracking_token: string;
          status: string;
          possible_duplicate_of: string | null;
          rejection_reason: string | null;
          rejected_at: string | null;
          rejected_by: string | null;
          resolved_at: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
          version: number;
        };
        Insert: {
          id?: string;
          company_id: string;
          request_no?: number;
          source: string;
          qr_code_id?: string | null;
          location_id?: string;
          asset_id?: string | null;
          site_id?: string;
          description?: string | null;
          perceived_severity?: string;
          trade_id?: string | null;
          reporter_employee_id?: string | null;
          reporter_name?: string | null;
          reporter_phone?: string | null;
          submitter_fingerprint?: string | null;
          tracking_token?: string;
          status?: string;
          possible_duplicate_of?: string | null;
          rejection_reason?: string | null;
          rejected_at?: string | null;
          rejected_by?: string | null;
          resolved_at?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
          version?: number;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_requests"]["Insert"]>;
        Relationships: [];
      };
      cmms_settings: {
        Row: {
          company_id: string;
          labor_rate_mode: string;
          default_hourly_rate: number | null;
          currency: string | null;
          public_reporting_enabled: boolean;
          require_wo_approval: boolean;
          require_quality_verification: boolean;
          similar_window_hours: number;
          max_live_jobs: number;
          assignment_undo_seconds: number;
          assignment_reminder_cooldown_minutes: number;
          sla_warning_percent: number;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          labor_rate_mode?: string;
          default_hourly_rate?: number | null;
          currency?: string | null;
          public_reporting_enabled?: boolean;
          require_wo_approval?: boolean;
          require_quality_verification?: boolean;
          similar_window_hours?: number;
          max_live_jobs?: number;
          assignment_undo_seconds?: number;
          assignment_reminder_cooldown_minutes?: number;
          sla_warning_percent?: number;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_settings"]["Insert"]>;
        Relationships: [];
      };
      cmms_sla_calendar_closures: {
        Row: { company_id: string; closed_on: string; note: string | null };
        Insert: { company_id: string; closed_on: string; note?: string | null };
        Update: Partial<Database["public"]["Tables"]["cmms_sla_calendar_closures"]["Insert"]>;
        Relationships: [];
      };
      cmms_sla_calendar_hours: {
        Row: { company_id: string; weekday: number; opens: string; closes: string };
        Insert: { company_id: string; weekday: number; opens: string; closes: string };
        Update: Partial<Database["public"]["Tables"]["cmms_sla_calendar_hours"]["Insert"]>;
        Relationships: [];
      };
      cmms_sla_policies: {
        Row: {
          company_id: string;
          priority: string;
          response_minutes: number | null;
          restoration_minutes: number | null;
          calendar: string;
          updated_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          priority: string;
          response_minutes?: number | null;
          restoration_minutes?: number | null;
          calendar?: string;
          updated_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_sla_policies"]["Insert"]>;
        Relationships: [];
      };
      cmms_staff: {
        Row: {
          id: string;
          company_id: string;
          employee_id: string;
          roles: string[];
          scope_site_ids: string[];
          trade_ids: string[];
          skills: string[];
          certifications: Json;
          backup_employee_id: string | null;
          is_active: boolean;
          notes: string | null;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          employee_id: string;
          roles: string[];
          scope_site_ids?: string[];
          trade_ids?: string[];
          skills?: string[];
          certifications?: Json;
          backup_employee_id?: string | null;
          is_active?: boolean;
          notes?: string | null;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_staff"]["Insert"]>;
        Relationships: [];
      };
      cmms_trades: {
        Row: {
          id: string;
          company_id: string;
          name: string;
          hourly_rate: number | null;
          is_general: boolean;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          name: string;
          hourly_rate?: number | null;
          is_general?: boolean;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_trades"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_assignments: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          employee_id: string;
          assignment_role: string;
          status: string;
          decline_reason: string | null;
          is_override: boolean;
          override_reason: string | null;
          assigned_by: string | null;
          assigned_at: string;
          responded_at: string | null;
          ended_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          employee_id: string;
          assignment_role?: string;
          status?: string;
          decline_reason?: string | null;
          is_override?: boolean;
          override_reason?: string | null;
          assigned_by?: string | null;
          assigned_at?: string;
          responded_at?: string | null;
          ended_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_assignments"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_checklists: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          template_id: string | null;
          name: string;
          items: Json;
          completed_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          template_id?: string | null;
          name: string;
          items?: Json;
          completed_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_checklists"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_costs: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          kind: string;
          description: string;
          part_no: string | null;
          vendor_name: string | null;
          invoice_no: string | null;
          quantity: number;
          unit_cost: number | null;
          amount: number | null;
          currency: string;
          exchange_rate_snapshot: number;
          stage: string;
          requested_by: string | null;
          recorded_by: string | null;
          approved_by: string | null;
          approved_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          kind: string;
          description: string;
          part_no?: string | null;
          vendor_name?: string | null;
          invoice_no?: string | null;
          quantity?: number;
          unit_cost?: number | null;
          currency: string;
          exchange_rate_snapshot?: number;
          stage?: string;
          requested_by?: string | null;
          recorded_by?: string | null;
          approved_by?: string | null;
          approved_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_costs"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_cycles: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          status: string;
          started_at: string;
          work_started_at: string | null;
          completed_at: string | null;
          verified_at: string | null;
          verified_by: string | null;
          outcome_reason: string | null;
          completion_note: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          status?: string;
          started_at?: string;
          work_started_at?: string | null;
          completed_at?: string | null;
          verified_at?: string | null;
          verified_by?: string | null;
          outcome_reason?: string | null;
          completion_note?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_cycles"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_holds: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          reason_id: string;
          note: string | null;
          pauses_sla: boolean;
          approval_status: string;
          approved_by: string | null;
          approved_at: string | null;
          started_at: string;
          ended_at: string | null;
          requested_by: string | null;
          ended_by: string | null;
          sla_credited_seconds: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          reason_id: string;
          note?: string | null;
          pauses_sla: boolean;
          approval_status?: string;
          approved_by?: string | null;
          approved_at?: string | null;
          started_at?: string;
          ended_at?: string | null;
          requested_by?: string | null;
          ended_by?: string | null;
          sla_credited_seconds?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_holds"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_labor_costs: {
        Row: {
          work_log_id: string;
          company_id: string;
          hourly_rate_snapshot: number;
          rate_source: string;
          currency: string;
          exchange_rate_snapshot: number;
          labor_cost: number | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          work_log_id: string;
          company_id: string;
          hourly_rate_snapshot: number;
          rate_source: string;
          currency: string;
          exchange_rate_snapshot?: number;
          labor_cost?: number | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_labor_costs"]["Insert"]>;
        Relationships: [];
      };
      cmms_wo_work_logs: {
        Row: {
          id: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          employee_id: string;
          started_at: string;
          ended_at: string | null;
          duration_minutes: number | null;
          end_reason: string | null;
          summary_note: string | null;
          client_event_id: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          work_order_id: string;
          cycle_no: number;
          employee_id: string;
          started_at?: string;
          ended_at?: string | null;
          end_reason?: string | null;
          summary_note?: string | null;
          client_event_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_wo_work_logs"]["Insert"]>;
        Relationships: [];
      };
      cmms_work_orders: {
        Row: {
          id: string;
          company_id: string;
          wo_no: number;
          title: string;
          description: string | null;
          origin: string;
          location_id: string;
          asset_id: string | null;
          site_id: string;
          trade_id: string | null;
          priority: string;
          status: string;
          financial_status: string;
          version: number;
          current_cycle_no: number;
          reopen_count: number;
          is_temporary_fix: boolean;
          parent_wo_id: string | null;
          approved_at: string | null;
          first_assigned_at: string | null;
          first_response_at: string | null;
          work_started_at: string | null;
          work_completed_at: string | null;
          verified_at: string | null;
          closed_at: string | null;
          cancelled_at: string | null;
          cancel_reason: string | null;
          response_due_at: string | null;
          restoration_due_at: string | null;
          response_breached: boolean | null;
          restoration_breached: boolean | null;
          original_sla_breached: boolean;
          sla_started_at: string | null;
          sla_clock_from: string | null;
          sla_calendar: string | null;
          sla_response_minutes: number | null;
          sla_restoration_minutes: number | null;
          sla_paused_at: string | null;
          sla_pause_provisional: boolean;
          sla_paused_seconds: number;
          created_by: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          company_id: string;
          wo_no?: number;
          title: string;
          description?: string | null;
          origin: string;
          location_id: string;
          asset_id?: string | null;
          site_id?: string;
          trade_id?: string | null;
          priority: string;
          status?: string;
          financial_status?: string;
          version?: number;
          current_cycle_no?: number;
          reopen_count?: number;
          is_temporary_fix?: boolean;
          parent_wo_id?: string | null;
          approved_at?: string | null;
          first_assigned_at?: string | null;
          first_response_at?: string | null;
          work_started_at?: string | null;
          work_completed_at?: string | null;
          verified_at?: string | null;
          closed_at?: string | null;
          cancelled_at?: string | null;
          cancel_reason?: string | null;
          response_due_at?: string | null;
          restoration_due_at?: string | null;
          response_breached?: boolean | null;
          restoration_breached?: boolean | null;
          original_sla_breached?: boolean;
          sla_started_at?: string | null;
          sla_clock_from?: string | null;
          sla_calendar?: string | null;
          sla_response_minutes?: number | null;
          sla_restoration_minutes?: number | null;
          sla_paused_at?: string | null;
          sla_pause_provisional?: boolean;
          sla_paused_seconds?: number;
          created_by?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["cmms_work_orders"]["Insert"]>;
        Relationships: [];
      };
      company_addons: {
        Row: {
          company_id: string;
          addon: string;
          enabled: boolean;
          enabled_at: string | null;
          enabled_by: string | null;
          disabled_at: string | null;
          disabled_by: string | null;
          notes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          company_id: string;
          addon: string;
          enabled?: boolean;
          enabled_at?: string | null;
          enabled_by?: string | null;
          disabled_at?: string | null;
          disabled_by?: string | null;
          notes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database["public"]["Tables"]["company_addons"]["Insert"]>;
        Relationships: [];
      };
    };
    // biome-ignore lint/complexity/noBannedTypes: Standard Supabase generated type
    Views: {};
    Functions: {
      // ── Core ────────────────────────────────────────────────────────────
      // Service role only: company name + employee code → auth.users.id, or null.
      core_sign_in_user: {
        Args: { p_company_name: string; p_employee_code: string };
        Returns: string | null;
      };
      // ── Maintenance state transitions. Service role only; each answers a JSON object.
      cmms_rpc_create_work_order: {
        Args: {
          p_company_id: string;
          p_title: string;
          p_priority: string;
          p_location_id?: string | null;
          p_asset_id?: string | null;
          p_trade_id?: string | null;
          p_description?: string | null;
          p_parent_wo_id?: string | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_convert_request: {
        Args: {
          p_company_id: string;
          p_request_id: string;
          p_expected_version: number;
          p_work_orders: Json;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_link_request: {
        Args: {
          p_company_id: string;
          p_request_id: string;
          p_expected_version: number;
          p_work_order_id: string;
          p_relation_role?: string;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_transition_request: {
        Args: {
          p_company_id: string;
          p_request_id: string;
          p_action: string;
          p_expected_version: number;
          p_reason?: string | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_transition_wo: {
        Args: {
          p_company_id: string;
          p_work_order_id: string;
          p_action: string;
          p_expected_version: number;
          p_reason?: string | null;
          p_options?: Json;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_manage_assignment: {
        Args: {
          p_company_id: string;
          p_work_order_id: string;
          p_action: string;
          p_employee_id: string;
          p_expected_version?: number | null;
          p_assignment_role?: string;
          p_is_override?: boolean;
          p_override_reason?: string | null;
          p_reason?: string | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_labor_session: {
        Args: {
          p_company_id: string;
          p_work_order_id: string;
          p_action: string;
          p_employee_id: string;
          p_expected_version?: number | null;
          p_client_event_id?: string | null;
          p_end_reason?: string;
          p_summary_note?: string | null;
          p_salary_hourly_rate?: number | null;
          p_salary_currency?: string | null;
          p_exchange_rate?: number | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_decide_hold: {
        Args: {
          p_company_id: string;
          p_hold_id: string;
          p_decision: string;
          p_reason?: string | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_asset_downtime: {
        Args: {
          p_company_id: string;
          p_asset_id: string;
          p_action: string;
          p_kind?: string;
          p_reason?: string | null;
          p_work_order_id?: string | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      // ── Maintenance 1B — 20261127000001_cmms_1b_sla_events.sql.
      cmms_rpc_undo_assignment: {
        Args: {
          p_company_id: string;
          p_work_order_id: string;
          p_assignment_id: string;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_remind_assignment: {
        Args: {
          p_company_id: string;
          p_work_order_id: string;
          p_assignment_id: string;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_rpc_save_sla_config: {
        Args: {
          p_company_id: string;
          p_policies?: Json | null;
          p_hours?: Json | null;
          p_closures?: Json | null;
          p_actor_user_id?: string | null;
          p_actor_employee_id?: string | null;
          p_idempotency_key?: string | null;
        };
        Returns: Json;
      };
      cmms_sla_config: {
        Args: { p_company_id: string };
        Returns: Json;
      };
      cmms_sla_sweep: {
        Args: { p_now?: string };
        Returns: Json;
      };
      cmms_events_ack: {
        Args: { p_ids: number[] };
        Returns: number;
      };
      cmms_housekeeping: {
        Args: Record<string, never>;
        Returns: undefined;
      };
      cmms_rate_limit_hit: {
        Args: { p_bucket: string; p_window_seconds: number; p_max: number };
        Returns: boolean;
      };
    };
    // biome-ignore lint/complexity/noBannedTypes: Standard Supabase generated type
    Enums: {};
    // biome-ignore lint/complexity/noBannedTypes: Standard Supabase generated type
    CompositeTypes: {};
  };
};
