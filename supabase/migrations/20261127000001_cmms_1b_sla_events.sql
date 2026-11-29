-- =====================================================================
-- Maintenance (CMMS) — release 1B, part 1: SLA engine and the event contract
-- =====================================================================
-- Requires the CMMS 1A schema, transitions and hardening migrations.
-- Additive: new columns, new tables, new functions and triggers. No existing
-- row is rewritten, and the 1A transition functions are left as they are; one
-- small 1A function is replaced (cmms_is_assigned_wo, see section 1). Safe to
-- run twice.
--
-- What it adds
--   1. Settings: load cap, undo window, reminder cooldown, warning threshold
--      (cmms_settings) and the "general trade" flag (cmms_trades.is_general).
--   2. SLA rules per priority (cmms_sla_policies) and the working calendar
--      (cmms_sla_calendar_hours / _closures).
--   3. The SLA engine: triggers on work orders and holds keep
--      response_due_at / restoration_due_at and the breach flags right.
--   4. The event contract (cmms_events): one row per thing that happened,
--      written in the same transaction as the change. Notifications and the
--      dispatch board read it; nothing here sends anything.
--   5. Two actions: undo an assignment (only while it waits for acceptance)
--      and remind a technician (with a cooldown).
--   6. cmms_sla_sweep(): run every 5 minutes; marks breaches, emits warnings.
--
-- How the SLA clock works
--   • It starts when the work order becomes workable: at creation when the
--     company does not require approval, otherwise at approval. The rule in
--     force at that moment is frozen on the work order.
--   • Response stops at the first acceptance (or an emergency start).
--     Restoration stops when work is completed, not at the quality check.
--   • A hold whose reason pauses the SLA stops both clocks, and its working
--     time is credited when it ends.
--   • A hold that needs approval stops them provisionally until the manager
--     decides (1A lets a technician accept, and the work resume, before that):
--       – nothing is judged "met" on the strength of a pause not yet approved;
--       – if the work resumes first, the hold's time stays credited meanwhile;
--       – approved: the credit stands; rejected: the clocks run again, the
--         credit is taken back, and a clock that had stopped is judged again
--         against the due date without it.
--   • Due date = clock start + target + credited stopped time, counted in
--     working time. A rule set to 'business_hours' uses the company's working
--     calendar; with no calendar set, every rule runs 24/7.
--   • Changing the priority gives the new target from that moment.
--   • Rejected or reopened work: the time between completion and the reopening
--     is credited; a restoration that was met runs again, a breach stays.
--   • Work orders that already exist are not given an SLA after the fact.
--
-- Breach flags: NULL = clock still running (or no target), FALSE = met,
-- TRUE = breached.
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Settings
-- ---------------------------------------------------------------------
ALTER TABLE public.cmms_settings
  -- A technician above this many active jobs is flagged on the board (a
  -- warning, never a block).
  ADD COLUMN IF NOT EXISTS max_live_jobs INTEGER NOT NULL DEFAULT 5
    CHECK (max_live_jobs BETWEEN 1 AND 50),
  -- How long "undo" stays possible; the technician's notice waits this long.
  ADD COLUMN IF NOT EXISTS assignment_undo_seconds INTEGER NOT NULL DEFAULT 10
    CHECK (assignment_undo_seconds BETWEEN 0 AND 60),
  ADD COLUMN IF NOT EXISTS assignment_reminder_cooldown_minutes INTEGER NOT NULL DEFAULT 15
    CHECK (assignment_reminder_cooldown_minutes BETWEEN 1 AND 240),
  -- Warn when this share of the target has been used.
  ADD COLUMN IF NOT EXISTS sla_warning_percent INTEGER NOT NULL DEFAULT 75
    CHECK (sla_warning_percent BETWEEN 50 AND 95);

-- A general trade matches a job of any trade (matched by this flag, never by
-- the trade's name).
ALTER TABLE public.cmms_trades
  ADD COLUMN IF NOT EXISTS is_general BOOLEAN NOT NULL DEFAULT FALSE;

-- An undone assignment is its own state: it never counted as work.
ALTER TABLE public.cmms_wo_assignments DROP CONSTRAINT IF EXISTS cmms_wo_assignments_status_check;
ALTER TABLE public.cmms_wo_assignments ADD CONSTRAINT cmms_wo_assignments_status_check
  CHECK (status IN ('pending', 'accepted', 'declined', 'reassigned', 'released', 'undone'));

-- ... and it gives the technician no view of the work order (they were never
-- told about it). Same function as 1A, with 'undone' left out like 'declined'.
CREATE OR REPLACE FUNCTION public.cmms_is_assigned_wo(p_wo_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.cmms_wo_assignments a
     WHERE a.work_order_id = p_wo_id
       AND a.employee_id = public.current_employee_id()
       AND a.company_id = public.current_company_id()
       AND a.status NOT IN ('declined', 'undone')
  );
$$;

-- ---------------------------------------------------------------------
-- 2. SLA rules and the working calendar
-- ---------------------------------------------------------------------
-- A missing row means the built-in default for that priority (see
-- cmms__sla_policy). NULL minutes = no target for that clock.
CREATE TABLE IF NOT EXISTS public.cmms_sla_policies (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  priority TEXT NOT NULL CHECK (priority IN ('P1', 'P2', 'P3', 'P4')),
  response_minutes INTEGER CHECK (response_minutes IS NULL OR response_minutes BETWEEN 1 AND 525600),
  restoration_minutes INTEGER CHECK (restoration_minutes IS NULL OR restoration_minutes BETWEEN 1 AND 525600),
  calendar TEXT NOT NULL DEFAULT 'business_hours' CHECK (calendar IN ('24x7', 'business_hours')),
  updated_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, priority)
);

-- One working window per weekday, in the company's time zone.
-- weekday: 0 = Sunday ... 6 = Saturday. A weekday with no row is closed.
CREATE TABLE IF NOT EXISTS public.cmms_sla_calendar_hours (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  opens TIME NOT NULL,
  closes TIME NOT NULL,
  PRIMARY KEY (company_id, weekday),
  CONSTRAINT cmms_sla_calendar_hours_window_check CHECK (opens < closes)
);

-- Whole days with no working time (public holidays).
CREATE TABLE IF NOT EXISTS public.cmms_sla_calendar_closures (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  closed_on DATE NOT NULL,
  note TEXT CHECK (note IS NULL OR length(note) <= 200),
  PRIMARY KEY (company_id, closed_on)
);

-- The rule for one priority: the company's own, else the default.
CREATE OR REPLACE FUNCTION public.cmms__sla_policy(p_company UUID, p_priority TEXT)
RETURNS public.cmms_sla_policies LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  v public.cmms_sla_policies;
BEGIN
  SELECT * INTO v FROM public.cmms_sla_policies p WHERE p.company_id = p_company AND p.priority = p_priority;
  IF NOT FOUND THEN
    v.company_id := p_company;
    v.priority := p_priority;
    SELECT d.response, d.restoration, d.calendar
      INTO v.response_minutes, v.restoration_minutes, v.calendar
      FROM (VALUES ('P1', 15, 240, '24x7'), ('P2', 60, 480, 'business_hours'),
                   ('P3', 240, 1440, 'business_hours'), ('P4', 480, 4320, 'business_hours'))
           AS d(priority, response, restoration, calendar)
     WHERE d.priority = p_priority;
  END IF;
  RETURN v;
END $$;

-- The company's time zone (same rule as the app: blank or UTC = the regional default).
CREATE OR REPLACE FUNCTION public.cmms__company_tz(p_company UUID)
RETURNS TEXT LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  v TEXT;
BEGIN
  SELECT NULLIF(btrim(c.timezone), '') INTO v FROM public.companies c WHERE c.id = p_company;
  IF v IS NULL OR upper(v) = 'UTC' THEN
    RETURN 'Asia/Hebron';
  END IF;
  BEGIN
    PERFORM NOW() AT TIME ZONE v;
  EXCEPTION WHEN OTHERS THEN
    RETURN 'Asia/Hebron';
  END;
  RETURN v;
END $$;

-- Working hours apply only to a 'business_hours' rule of a company that set a calendar.
CREATE OR REPLACE FUNCTION public.cmms__sla_uses_hours(p_company UUID, p_calendar TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT COALESCE(p_calendar, '24x7') = 'business_hours'
     AND EXISTS (SELECT 1 FROM public.cmms_sla_calendar_hours h WHERE h.company_id = p_company);
$$;

-- The moment p_seconds of working time after p_from.
CREATE OR REPLACE FUNCTION public.cmms__sla_add(p_company UUID, p_calendar TEXT, p_from TIMESTAMPTZ, p_seconds NUMERIC)
RETURNS TIMESTAMPTZ LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  v_left NUMERIC := GREATEST(COALESCE(p_seconds, 0), 0);
  v_tz TEXT;
  v_day DATE;
  v_hours public.cmms_sla_calendar_hours;
  v_open TIMESTAMPTZ;
  v_close TIMESTAMPTZ;
  v_room NUMERIC;
  v_guard INTEGER := 0;
BEGIN
  IF p_from IS NULL OR p_seconds IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT public.cmms__sla_uses_hours(p_company, p_calendar) THEN
    RETURN p_from + make_interval(secs => v_left::DOUBLE PRECISION);
  END IF;
  v_tz := public.cmms__company_tz(p_company);
  v_day := (p_from AT TIME ZONE v_tz)::DATE;
  LOOP
    v_guard := v_guard + 1;
    -- A calendar with no usable day in four years: never hang, count 24/7.
    IF v_guard > 1500 THEN
      RETURN p_from + make_interval(secs => GREATEST(p_seconds, 0)::DOUBLE PRECISION);
    END IF;
    SELECT * INTO v_hours FROM public.cmms_sla_calendar_hours h
     WHERE h.company_id = p_company AND h.weekday = EXTRACT(DOW FROM v_day)::INTEGER;
    IF FOUND AND NOT EXISTS (SELECT 1 FROM public.cmms_sla_calendar_closures x
                              WHERE x.company_id = p_company AND x.closed_on = v_day) THEN
      v_open := GREATEST(p_from, (v_day + v_hours.opens) AT TIME ZONE v_tz);
      v_close := (v_day + v_hours.closes) AT TIME ZONE v_tz;
      IF v_open < v_close THEN
        v_room := EXTRACT(EPOCH FROM (v_close - v_open));
        IF v_left <= v_room THEN
          RETURN v_open + make_interval(secs => v_left::DOUBLE PRECISION);
        END IF;
        v_left := v_left - v_room;
      END IF;
    END IF;
    v_day := v_day + 1;
  END LOOP;
END $$;

-- Working time, in seconds, between two moments.
CREATE OR REPLACE FUNCTION public.cmms__sla_between(p_company UUID, p_calendar TEXT, p_a TIMESTAMPTZ, p_b TIMESTAMPTZ)
RETURNS NUMERIC LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE
  v_total NUMERIC := 0;
  v_tz TEXT;
  v_day DATE;
  v_last DATE;
  v_hours public.cmms_sla_calendar_hours;
  v_open TIMESTAMPTZ;
  v_close TIMESTAMPTZ;
BEGIN
  IF p_a IS NULL OR p_b IS NULL OR p_b <= p_a THEN
    RETURN 0;
  END IF;
  IF NOT public.cmms__sla_uses_hours(p_company, p_calendar) THEN
    RETURN EXTRACT(EPOCH FROM (p_b - p_a));
  END IF;
  v_tz := public.cmms__company_tz(p_company);
  v_day := (p_a AT TIME ZONE v_tz)::DATE;
  v_last := LEAST((p_b AT TIME ZONE v_tz)::DATE, v_day + 1500);
  WHILE v_day <= v_last LOOP
    SELECT * INTO v_hours FROM public.cmms_sla_calendar_hours h
     WHERE h.company_id = p_company AND h.weekday = EXTRACT(DOW FROM v_day)::INTEGER;
    IF FOUND AND NOT EXISTS (SELECT 1 FROM public.cmms_sla_calendar_closures x
                              WHERE x.company_id = p_company AND x.closed_on = v_day) THEN
      v_open := GREATEST(p_a, (v_day + v_hours.opens) AT TIME ZONE v_tz);
      v_close := LEAST(p_b, (v_day + v_hours.closes) AT TIME ZONE v_tz);
      IF v_close > v_open THEN
        v_total := v_total + EXTRACT(EPOCH FROM (v_close - v_open));
      END IF;
    END IF;
    v_day := v_day + 1;
  END LOOP;
  RETURN v_total;
END $$;

-- ---------------------------------------------------------------------
-- 3. The event contract
-- ---------------------------------------------------------------------
-- One row per thing that happened, written with the change itself.
--   deliver_after  a consumer must not act on the row before this moment
--                  (a new assignment waits out the undo window).
--   delivered_at   set by the consumer once it has acted (cmms_events_ack).
--   cancelled_at   the row no longer needs acting on (the assignment was
--                  taken back before its notice went out).
--   employee_id    the technician the event is about, when there is one.
--   dedupe_key     the same key is recorded once per company.
-- The board uses id as a cursor: "anything after the last id I saw?".
CREATE TABLE IF NOT EXISTS public.cmms_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'assignment.created', 'assignment.accepted', 'assignment.declined', 'assignment.reassigned',
    'assignment.released', 'assignment.undone', 'assignment.reminder',
    'sla.started', 'sla.paused', 'sla.resumed', 'sla.rescheduled',
    'sla.response_warning', 'sla.response_breached', 'sla.response_met',
    'sla.restoration_warning', 'sla.restoration_breached', 'sla.restoration_met'
  )),
  work_order_id UUID,
  assignment_id UUID,
  employee_id UUID,
  actor_user_id UUID,
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  dedupe_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deliver_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  CONSTRAINT cmms_events_wo_fk FOREIGN KEY (company_id, work_order_id)
    REFERENCES public.cmms_work_orders(company_id, id),
  CONSTRAINT cmms_events_assignment_fk FOREIGN KEY (company_id, assignment_id)
    REFERENCES public.cmms_wo_assignments(company_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cmms_events_dedupe
  ON public.cmms_events(company_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_events_company ON public.cmms_events(company_id, id);
CREATE INDEX IF NOT EXISTS idx_cmms_events_outbox ON public.cmms_events(deliver_after)
  WHERE delivered_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_events_employee ON public.cmms_events(company_id, employee_id, id)
  WHERE employee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_events_assignment ON public.cmms_events(assignment_id, event_type)
  WHERE assignment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cmms_events_wo ON public.cmms_events(work_order_id, id)
  WHERE work_order_id IS NOT NULL;

-- What happened never changes; only "delivered" and "cancelled" are stamped, once.
CREATE OR REPLACE FUNCTION public.cmms_events_guard()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF (to_jsonb(NEW) - 'delivered_at' - 'cancelled_at') IS DISTINCT FROM (to_jsonb(OLD) - 'delivered_at' - 'cancelled_at')
     OR (OLD.delivered_at IS NOT NULL AND NEW.delivered_at IS DISTINCT FROM OLD.delivered_at)
     OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'cmms_events rows cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_events_guard ON public.cmms_events;
CREATE TRIGGER cmms_events_guard BEFORE UPDATE ON public.cmms_events
  FOR EACH ROW EXECUTE FUNCTION public.cmms_events_guard();

-- Record an event. Returns FALSE when its dedupe key was already recorded.
CREATE OR REPLACE FUNCTION public.cmms__emit(
  p_company UUID, p_type TEXT, p_wo UUID, p_assignment UUID, p_employee UUID, p_actor UUID,
  p_payload JSONB DEFAULT '{}'::JSONB, p_deliver_after TIMESTAMPTZ DEFAULT NULL, p_dedupe TEXT DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  INSERT INTO public.cmms_events
    (company_id, event_type, work_order_id, assignment_id, employee_id, actor_user_id, payload, deliver_after, dedupe_key)
  VALUES (p_company, p_type, p_wo, p_assignment, p_employee, p_actor, COALESCE(p_payload, '{}'::JSONB),
          COALESCE(p_deliver_after, NOW()), p_dedupe)
  ON CONFLICT (company_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
  RETURN FOUND;
END $$;

-- A consumer marks the events it has acted on.
CREATE OR REPLACE FUNCTION public.cmms_events_ack(p_ids BIGINT[])
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE public.cmms_events SET delivered_at = NOW()
   WHERE id = ANY(COALESCE(p_ids, '{}'::BIGINT[])) AND delivered_at IS NULL AND cancelled_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

-- ---------------------------------------------------------------------
-- 4. SLA state on the work order
-- ---------------------------------------------------------------------
ALTER TABLE public.cmms_work_orders
  -- When the SLA began (approval, or creation when approval is not required).
  ADD COLUMN IF NOT EXISTS sla_started_at TIMESTAMPTZ,
  -- Where the running clocks count from: the start, or the last priority change.
  ADD COLUMN IF NOT EXISTS sla_clock_from TIMESTAMPTZ,
  -- The rule frozen at that moment.
  ADD COLUMN IF NOT EXISTS sla_calendar TEXT CHECK (sla_calendar IS NULL OR sla_calendar IN ('24x7', 'business_hours')),
  ADD COLUMN IF NOT EXISTS sla_response_minutes INTEGER,
  ADD COLUMN IF NOT EXISTS sla_restoration_minutes INTEGER,
  -- Set while a hold stops the clocks.
  ADD COLUMN IF NOT EXISTS sla_paused_at TIMESTAMPTZ,
  -- TRUE while the hold stopping them still waits for approval.
  ADD COLUMN IF NOT EXISTS sla_pause_provisional BOOLEAN NOT NULL DEFAULT FALSE,
  -- Working time credited back since sla_clock_from (holds, time waiting after completion).
  ADD COLUMN IF NOT EXISTS sla_paused_seconds NUMERIC NOT NULL DEFAULT 0 CHECK (sla_paused_seconds >= 0);

-- What this hold has credited to its work order's clocks (set by the engine only).
ALTER TABLE public.cmms_wo_holds
  ADD COLUMN IF NOT EXISTS sla_credited_seconds NUMERIC NOT NULL DEFAULT 0 CHECK (sla_credited_seconds >= 0);

CREATE INDEX IF NOT EXISTS idx_cmms_work_orders_sla_running ON public.cmms_work_orders(company_id)
  WHERE sla_started_at IS NOT NULL AND sla_paused_at IS NULL AND status IN ('open', 'in_progress', 'on_hold');

-- Keeps the SLA figures right on every write to a work order.
CREATE OR REPLACE FUNCTION public.cmms_wo_sla()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_policy public.cmms_sla_policies;
  v_stop TIMESTAMPTZ;
  v_recompute BOOLEAN := FALSE;
BEGIN
  IF NEW.sla_started_at IS NULL THEN
    -- Start: the work order has just become workable.
    IF NEW.status IN ('open', 'in_progress') AND (TG_OP = 'INSERT' OR OLD.status = 'pending_approval') THEN
      v_policy := public.cmms__sla_policy(NEW.company_id, NEW.priority);
      NEW.sla_started_at := COALESCE(NEW.approved_at, NEW.created_at, NOW());
      NEW.sla_clock_from := NEW.sla_started_at;
      NEW.sla_calendar := v_policy.calendar;
      NEW.sla_response_minutes := v_policy.response_minutes;
      NEW.sla_restoration_minutes := v_policy.restoration_minutes;
      NEW.sla_paused_at := NULL;
      NEW.sla_pause_provisional := FALSE;
      NEW.sla_paused_seconds := 0;
      NEW.response_breached := NULL;
      NEW.restoration_breached := NULL;
      v_recompute := TRUE;
    ELSE
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- A new priority: the new target counts from now.
    IF NEW.priority IS DISTINCT FROM OLD.priority AND NEW.status NOT IN ('closed', 'cancelled') THEN
      v_policy := public.cmms__sla_policy(NEW.company_id, NEW.priority);
      NEW.sla_calendar := v_policy.calendar;
      NEW.sla_response_minutes := v_policy.response_minutes;
      NEW.sla_restoration_minutes := v_policy.restoration_minutes;
      NEW.sla_clock_from := NOW();
      NEW.sla_paused_seconds := 0;
      v_recompute := TRUE;
    END IF;
    -- Work rejected or reopened: the wait since completion is credited, and a
    -- restoration that was met runs again.
    IF OLD.work_completed_at IS NOT NULL AND NEW.work_completed_at IS NULL THEN
      NEW.sla_paused_seconds := NEW.sla_paused_seconds + public.cmms__sla_between(
        NEW.company_id, NEW.sla_calendar, GREATEST(OLD.work_completed_at, NEW.sla_clock_from), NOW());
      IF NEW.restoration_breached IS FALSE THEN
        NEW.restoration_breached := NULL;
      END IF;
      v_recompute := TRUE;
    END IF;
    -- A credit was taken back (a hold rejected after the work had resumed):
    -- a clock that an event had stopped is judged again below.
    IF NEW.sla_paused_seconds < OLD.sla_paused_seconds AND NEW.sla_clock_from IS NOT DISTINCT FROM OLD.sla_clock_from THEN
      IF NEW.response_breached IS FALSE THEN
        NEW.response_breached := NULL;
      END IF;
      IF NEW.restoration_breached IS FALSE THEN
        NEW.restoration_breached := NULL;
      END IF;
    END IF;
    IF NEW.sla_paused_seconds IS DISTINCT FROM OLD.sla_paused_seconds
       OR NEW.sla_clock_from IS DISTINCT FROM OLD.sla_clock_from
       OR NEW.sla_calendar IS DISTINCT FROM OLD.sla_calendar
       OR NEW.sla_response_minutes IS DISTINCT FROM OLD.sla_response_minutes
       OR NEW.sla_restoration_minutes IS DISTINCT FROM OLD.sla_restoration_minutes THEN
      v_recompute := TRUE;
    END IF;
    -- The clocks are stopping: whatever was already late is late.
    IF OLD.sla_paused_at IS NULL AND NEW.sla_paused_at IS NOT NULL THEN
      IF NEW.response_breached IS NULL AND NEW.response_due_at < NEW.sla_paused_at
         AND LEAST(NEW.first_response_at, NEW.work_started_at) IS NULL THEN
        NEW.response_breached := TRUE;
      END IF;
      IF NEW.restoration_breached IS NULL AND NEW.restoration_due_at < NEW.sla_paused_at
         AND NEW.work_completed_at IS NULL THEN
        NEW.restoration_breached := TRUE;
      END IF;
    END IF;
  END IF;

  -- Due dates of the clocks still running.
  IF v_recompute THEN
    IF NEW.response_breached IS NULL THEN
      NEW.response_due_at := CASE WHEN NEW.sla_response_minutes IS NULL THEN NULL ELSE
        public.cmms__sla_add(NEW.company_id, NEW.sla_calendar, NEW.sla_clock_from,
                             NEW.sla_response_minutes * 60 + NEW.sla_paused_seconds) END;
    END IF;
    IF NEW.restoration_breached IS NULL THEN
      NEW.restoration_due_at := CASE WHEN NEW.sla_restoration_minutes IS NULL THEN NULL ELSE
        public.cmms__sla_add(NEW.company_id, NEW.sla_calendar, NEW.sla_clock_from,
                             NEW.sla_restoration_minutes * 60 + NEW.sla_paused_seconds) END;
    END IF;
  END IF;

  -- A clock stopped by an event is judged now, unless the pause it happened
  -- in still waits for approval: then the verdict waits for that decision.
  -- During an approved pause nothing new can be late (what was already late
  -- was marked when the pause began).
  IF NOT (NEW.sla_paused_at IS NOT NULL AND NEW.sla_pause_provisional) THEN
    -- Response: the first acceptance, or work that began without one.
    IF NEW.response_breached IS NULL AND NEW.response_due_at IS NOT NULL THEN
      v_stop := LEAST(NEW.first_response_at, NEW.work_started_at);
      IF v_stop IS NOT NULL THEN
        NEW.response_breached := NEW.sla_paused_at IS NULL AND v_stop > NEW.response_due_at;
      END IF;
    END IF;
    -- Restoration: work completed (the quality check is not part of it).
    IF NEW.restoration_breached IS NULL AND NEW.restoration_due_at IS NOT NULL AND NEW.work_completed_at IS NOT NULL THEN
      NEW.restoration_breached := NEW.sla_paused_at IS NULL AND NEW.work_completed_at > NEW.restoration_due_at;
    END IF;
  END IF;
  -- Once breached, the work order keeps saying so, whatever happens later.
  IF NEW.response_breached OR NEW.restoration_breached THEN
    NEW.original_sla_breached := TRUE;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_work_orders_sla ON public.cmms_work_orders;
CREATE TRIGGER cmms_work_orders_sla BEFORE INSERT OR UPDATE ON public.cmms_work_orders
  FOR EACH ROW EXECUTE FUNCTION public.cmms_wo_sla();

-- Says what the SLA engine just decided.
CREATE OR REPLACE FUNCTION public.cmms_wo_sla_events()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_dues JSONB;
  v_started BOOLEAN;
BEGIN
  IF NEW.sla_started_at IS NULL THEN
    RETURN NULL;
  END IF;
  v_dues := jsonb_build_object('response_due_at', NEW.response_due_at, 'restoration_due_at', NEW.restoration_due_at,
                               'priority', NEW.priority, 'calendar', NEW.sla_calendar);
  v_started := TG_OP = 'INSERT' OR OLD.sla_started_at IS NULL;
  IF v_started THEN
    PERFORM public.cmms__emit(NEW.company_id, 'sla.started', NEW.id, NULL, NULL, NULL, v_dues);
  ELSE
    IF OLD.sla_paused_at IS NULL AND NEW.sla_paused_at IS NOT NULL THEN
      PERFORM public.cmms__emit(NEW.company_id, 'sla.paused', NEW.id, NULL, NULL, NULL, v_dues);
    ELSIF OLD.sla_paused_at IS NOT NULL AND NEW.sla_paused_at IS NULL THEN
      PERFORM public.cmms__emit(NEW.company_id, 'sla.resumed', NEW.id, NULL, NULL, NULL, v_dues);
    ELSIF NEW.response_due_at IS DISTINCT FROM OLD.response_due_at
       OR NEW.restoration_due_at IS DISTINCT FROM OLD.restoration_due_at THEN
      PERFORM public.cmms__emit(NEW.company_id, 'sla.rescheduled', NEW.id, NULL, NULL, NULL, v_dues);
    END IF;
  END IF;
  IF NEW.response_breached IS NOT NULL AND (v_started OR NEW.response_breached IS DISTINCT FROM OLD.response_breached) THEN
    PERFORM public.cmms__emit(NEW.company_id,
      CASE WHEN NEW.response_breached THEN 'sla.response_breached' ELSE 'sla.response_met' END,
      NEW.id, NULL, NULL, NULL, v_dues);
  END IF;
  IF NEW.restoration_breached IS NOT NULL AND (v_started OR NEW.restoration_breached IS DISTINCT FROM OLD.restoration_breached) THEN
    PERFORM public.cmms__emit(NEW.company_id,
      CASE WHEN NEW.restoration_breached THEN 'sla.restoration_breached' ELSE 'sla.restoration_met' END,
      NEW.id, NULL, NULL, NULL, v_dues);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS cmms_work_orders_sla_events ON public.cmms_work_orders;
CREATE TRIGGER cmms_work_orders_sla_events AFTER INSERT OR UPDATE ON public.cmms_work_orders
  FOR EACH ROW EXECUTE FUNCTION public.cmms_wo_sla_events();

-- Holds stop and restart the clocks.
--   starts (reason pauses the SLA)        clocks stop; provisionally while it waits for approval
--   ends, not rejected                    its working time is credited (provisionally if undecided)
--   rejected while open                   clocks run again, nothing credited
--   rejected after it ended               the credit is taken back
--   approved                              the pause / the credit stands
--
-- What a hold credits is kept on the hold (sla_credited_seconds), so taking it
-- back is exact. Only this function sets that column.
CREATE OR REPLACE FUNCTION public.cmms_wo_holds_sla_credit()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_wo public.cmms_work_orders;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.sla_credited_seconds := 0;
    RETURN NEW;
  END IF;
  NEW.sla_credited_seconds := OLD.sla_credited_seconds;
  IF NOT NEW.pauses_sla THEN
    RETURN NEW;
  END IF;
  IF NEW.approval_status = 'rejected' THEN
    NEW.sla_credited_seconds := 0;
  ELSIF OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL THEN
    SELECT * INTO v_wo FROM public.cmms_work_orders
     WHERE id = NEW.work_order_id AND company_id = NEW.company_id;
    IF FOUND AND v_wo.sla_started_at IS NOT NULL THEN
      NEW.sla_credited_seconds := public.cmms__sla_between(NEW.company_id, v_wo.sla_calendar,
                                    GREATEST(NEW.started_at, v_wo.sla_clock_from), NEW.ended_at);
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS cmms_wo_holds_sla_credit ON public.cmms_wo_holds;
CREATE TRIGGER cmms_wo_holds_sla_credit BEFORE INSERT OR UPDATE ON public.cmms_wo_holds
  FOR EACH ROW EXECUTE FUNCTION public.cmms_wo_holds_sla_credit();

-- Carries the hold's effect to its work order.
CREATE OR REPLACE FUNCTION public.cmms_wo_holds_sla()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_wo public.cmms_work_orders;
  v_delta NUMERIC;
  v_since TIMESTAMPTZ;
  v_provisional BOOLEAN;
BEGIN
  IF NOT NEW.pauses_sla THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_wo FROM public.cmms_work_orders
   WHERE id = NEW.work_order_id AND company_id = NEW.company_id
   FOR UPDATE;
  IF NOT FOUND OR v_wo.sla_started_at IS NULL THEN
    RETURN NULL;
  END IF;
  v_delta := NEW.sla_credited_seconds - CASE WHEN TG_OP = 'UPDATE' THEN OLD.sla_credited_seconds ELSE 0 END;
  -- A credit is taken back only from the clock it was given to: a priority
  -- change since then restarted the clock without it.
  IF v_delta < 0 AND (NEW.ended_at IS NULL OR v_wo.sla_clock_from > NEW.ended_at) THEN
    v_delta := 0;
  END IF;
  SELECT min(h.started_at), COALESCE(bool_and(h.approval_status = 'pending'), FALSE)
    INTO v_since, v_provisional
    FROM public.cmms_wo_holds h
   WHERE h.company_id = NEW.company_id AND h.work_order_id = NEW.work_order_id
     AND h.pauses_sla AND h.ended_at IS NULL AND h.approval_status <> 'rejected';
  v_provisional := v_since IS NOT NULL AND v_provisional;
  UPDATE public.cmms_work_orders
     SET sla_paused_seconds = GREATEST(sla_paused_seconds + v_delta, 0),
         sla_paused_at = CASE WHEN v_since IS NULL THEN NULL ELSE COALESCE(sla_paused_at, v_since) END,
         sla_pause_provisional = v_provisional
   WHERE id = v_wo.id
     AND (v_delta <> 0 OR (sla_paused_at IS NULL) <> (v_since IS NULL) OR sla_pause_provisional <> v_provisional);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS cmms_wo_holds_sla ON public.cmms_wo_holds;
CREATE TRIGGER cmms_wo_holds_sla AFTER INSERT OR UPDATE ON public.cmms_wo_holds
  FOR EACH ROW EXECUTE FUNCTION public.cmms_wo_holds_sla();

-- ---------------------------------------------------------------------
-- 5. Assignment events
-- ---------------------------------------------------------------------
-- A new assignment's notice waits out the undo window. When an assignment
-- ends before that notice went out, the notice is cancelled; the ending event
-- says whether the technician had been told (payload.notice_sent).
CREATE OR REPLACE FUNCTION public.cmms_wo_assignments_events()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_delay INTEGER;
  v_cancelled INTEGER := 0;
  v_type TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'pending' THEN
      SELECT COALESCE(s.assignment_undo_seconds, 10) INTO v_delay
        FROM (SELECT 1) one LEFT JOIN public.cmms_settings s ON s.company_id = NEW.company_id;
      PERFORM public.cmms__emit(NEW.company_id, 'assignment.created', NEW.work_order_id, NEW.id, NEW.employee_id,
        NEW.assigned_by, jsonb_build_object('role', NEW.assignment_role, 'is_override', NEW.is_override),
        NEW.assigned_at + make_interval(secs => v_delay));
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NULL;
  END IF;
  v_type := CASE NEW.status WHEN 'accepted' THEN 'assignment.accepted' WHEN 'declined' THEN 'assignment.declined'
                            WHEN 'reassigned' THEN 'assignment.reassigned' WHEN 'released' THEN 'assignment.released'
                            WHEN 'undone' THEN 'assignment.undone' END;
  IF v_type IS NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.status IN ('reassigned', 'released', 'undone') THEN
    UPDATE public.cmms_events SET cancelled_at = NOW()
     WHERE assignment_id = NEW.id AND event_type = 'assignment.created'
       AND delivered_at IS NULL AND cancelled_at IS NULL;
    GET DIAGNOSTICS v_cancelled = ROW_COUNT;
  END IF;
  PERFORM public.cmms__emit(NEW.company_id, v_type, NEW.work_order_id, NEW.id, NEW.employee_id, NULL,
    jsonb_build_object('role', NEW.assignment_role, 'was', OLD.status, 'notice_sent', v_cancelled = 0)
      || CASE WHEN NEW.status = 'declined' THEN jsonb_build_object('reason', NEW.decline_reason) ELSE '{}'::JSONB END);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS cmms_wo_assignments_events ON public.cmms_wo_assignments;
CREATE TRIGGER cmms_wo_assignments_events AFTER INSERT OR UPDATE OF status ON public.cmms_wo_assignments
  FOR EACH ROW EXECUTE FUNCTION public.cmms_wo_assignments_events();

-- ---------------------------------------------------------------------
-- 6. Undo an assignment
-- ---------------------------------------------------------------------
-- Takes back an assignment the caller has just made, and only while the
-- technician has not answered. A refusal is an answer, not an error:
--   { undone: false, reason: 'accepted' | 'declined' | 'not_pending' |
--                            'window_expired' | 'reassignment' | 'has_members' }
-- and nothing changes. Works without expected_version, so a technician
-- accepting at the same moment gets a clean 'accepted' instead of a conflict.
CREATE OR REPLACE FUNCTION public.cmms_rpc_undo_assignment(
  p_company_id UUID, p_work_order_id UUID, p_assignment_id UUID,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
  v_after public.cmms_work_orders;
  v_asg public.cmms_wo_assignments;
  v_window INTEGER;
  v_refusal TEXT;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'assignment:undo', p_actor_user_id,
    jsonb_build_array(p_work_order_id, p_assignment_id, p_actor_employee_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  v := public.cmms__lock_wo(p_company_id, p_work_order_id, NULL);
  SELECT * INTO v_asg FROM public.cmms_wo_assignments
   WHERE id = p_assignment_id AND company_id = p_company_id AND work_order_id = v.id
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'assignment not found');
  END IF;
  IF p_actor_user_id IS NULL OR v_asg.assigned_by IS DISTINCT FROM p_actor_user_id THEN
    PERFORM public.cmms__fail('CMFR0', 'only the person who made the assignment can undo it');
  END IF;
  SELECT COALESCE(s.assignment_undo_seconds, 10) INTO v_window
    FROM (SELECT 1) one LEFT JOIN public.cmms_settings s ON s.company_id = p_company_id;

  v_refusal := CASE
    WHEN v_asg.status = 'accepted' THEN 'accepted'
    WHEN v_asg.status = 'declined' THEN 'declined'
    WHEN v_asg.status <> 'pending' THEN 'not_pending'
    WHEN v.status IN ('closed', 'cancelled', 'pending_verification') THEN 'not_pending'
    -- Five seconds of grace for the round trip.
    WHEN NOW() > v_asg.assigned_at + make_interval(secs => v_window + 5) THEN 'window_expired'
    -- A reassignment also ended someone else's assignment; that is not put back.
    WHEN EXISTS (SELECT 1 FROM public.cmms_audit_logs l
                  WHERE l.company_id = p_company_id AND l.entity_type = 'assignment'
                    AND l.entity_id = v_asg.id AND l.action = 'reassign') THEN 'reassignment'
    WHEN v_asg.assignment_role = 'lead' AND EXISTS (
           SELECT 1 FROM public.cmms_wo_assignments o
            WHERE o.work_order_id = v.id AND o.id <> v_asg.id AND o.status IN ('pending', 'accepted')) THEN 'has_members'
  END;
  IF v_refusal IS NOT NULL THEN
    RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
      jsonb_build_object('work_order_id', v.id, 'assignment_id', v_asg.id, 'undone', FALSE, 'reason', v_refusal)
        || public.cmms__wo_brief(v));
  END IF;

  UPDATE public.cmms_wo_assignments SET status = 'undone', ended_at = NOW() WHERE id = v_asg.id;
  -- If nothing else was ever really assigned (earlier undone ones do not
  -- count), the work order was never assigned.
  UPDATE public.cmms_work_orders w
     SET first_assigned_at = CASE WHEN EXISTS (SELECT 1 FROM public.cmms_wo_assignments o
                                                WHERE o.work_order_id = w.id AND o.id <> v_asg.id
                                                  AND o.status <> 'undone')
                                  THEN w.first_assigned_at ELSE NULL END,
         version = w.version + 1
   WHERE w.id = v.id
  RETURNING * INTO v_after;
  PERFORM public.cmms__audit(p_company_id, 'assignment', v_asg.id, v.id, 'undo',
    p_actor_user_id, p_actor_employee_id, NULL,
    jsonb_build_object('employee_id', v_asg.employee_id, 'status', 'pending'),
    jsonb_build_object('employee_id', v_asg.employee_id, 'status', 'undone', 'role', v_asg.assignment_role),
    p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    jsonb_build_object('work_order_id', v.id, 'assignment_id', v_asg.id, 'undone', TRUE)
      || public.cmms__wo_brief(v_after));
END $$;

-- ---------------------------------------------------------------------
-- 7. Remind a technician who has not answered
-- ---------------------------------------------------------------------
-- Records a real event the technician's screen shows. One reminder per
-- assignment per cooldown; a refusal is an answer:
--   { reminded: false, reason: 'not_pending' | 'cooldown', next_at }
CREATE OR REPLACE FUNCTION public.cmms_rpc_remind_assignment(
  p_company_id UUID, p_work_order_id UUID, p_assignment_id UUID,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v public.cmms_work_orders;
  v_asg public.cmms_wo_assignments;
  v_cooldown INTEGER;
  v_last TIMESTAMPTZ;
  v_count INTEGER;
  v_base JSONB;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'assignment:remind', p_actor_user_id,
    jsonb_build_array(p_work_order_id, p_assignment_id, p_actor_employee_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  v := public.cmms__lock_wo(p_company_id, p_work_order_id, NULL);
  SELECT * INTO v_asg FROM public.cmms_wo_assignments
   WHERE id = p_assignment_id AND company_id = p_company_id AND work_order_id = v.id
   FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'assignment not found');
  END IF;
  v_base := jsonb_build_object('work_order_id', v.id, 'assignment_id', v_asg.id);
  IF v_asg.status <> 'pending' OR v.status IN ('closed', 'cancelled', 'pending_verification') THEN
    RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
      v_base || jsonb_build_object('reminded', FALSE, 'reason', 'not_pending'));
  END IF;
  SELECT COALESCE(s.assignment_reminder_cooldown_minutes, 15) INTO v_cooldown
    FROM (SELECT 1) one LEFT JOIN public.cmms_settings s ON s.company_id = p_company_id;
  SELECT max(e.created_at), count(*) INTO v_last, v_count FROM public.cmms_events e
   WHERE e.assignment_id = v_asg.id AND e.event_type = 'assignment.reminder';
  IF v_last IS NOT NULL AND v_last > NOW() - make_interval(mins => v_cooldown) THEN
    RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
      v_base || jsonb_build_object('reminded', FALSE, 'reason', 'cooldown',
                                   'next_at', v_last + make_interval(mins => v_cooldown)));
  END IF;
  PERFORM public.cmms__emit(p_company_id, 'assignment.reminder', v.id, v_asg.id, v_asg.employee_id, p_actor_user_id,
    jsonb_build_object('role', v_asg.assignment_role, 'count', v_count + 1, 'assigned_at', v_asg.assigned_at));
  PERFORM public.cmms__audit(p_company_id, 'assignment', v_asg.id, v.id, 'remind',
    p_actor_user_id, p_actor_employee_id, NULL, NULL,
    jsonb_build_object('employee_id', v_asg.employee_id, 'count', v_count + 1), p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key,
    v_base || jsonb_build_object('reminded', TRUE, 'count', v_count + 1,
                                 'next_at', NOW() + make_interval(mins => v_cooldown)));
END $$;

-- ---------------------------------------------------------------------
-- 8. The sweep (every 5 minutes)
-- ---------------------------------------------------------------------
-- Marks the clocks that ran out and warns about the ones about to. A work
-- order whose clocks are stopped by a hold is skipped. Each warning is
-- recorded once per due date. Does not touch version: nothing a user was
-- looking at has changed.
-- The list is read without locks. Only a row about to be marked is locked,
-- and its conditions are checked again under that lock; a row someone else is
-- changing at that moment is left for the next run.
CREATE OR REPLACE FUNCTION public.cmms_sla_sweep(p_now TIMESTAMPTZ DEFAULT NOW())
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  w RECORD;
  v_checked INTEGER := 0;
  v_response_breached INTEGER := 0;
  v_restoration_breached INTEGER := 0;
  v_response_warned INTEGER := 0;
  v_restoration_warned INTEGER := 0;
  v_share NUMERIC;
  v_rows INTEGER;
BEGIN
  FOR w IN
    SELECT o.id, o.company_id, o.sla_calendar, o.priority,
           o.response_due_at, o.response_breached, o.sla_response_minutes,
           o.restoration_due_at, o.restoration_breached, o.sla_restoration_minutes,
           COALESCE(s.sla_warning_percent, 75) AS warning_percent
      FROM public.cmms_work_orders o
      LEFT JOIN public.cmms_settings s ON s.company_id = o.company_id
     WHERE o.sla_started_at IS NOT NULL AND o.sla_paused_at IS NULL
       AND o.status IN ('open', 'in_progress', 'on_hold')
       AND ((o.response_breached IS NULL AND o.response_due_at IS NOT NULL)
         OR (o.restoration_breached IS NULL AND o.restoration_due_at IS NOT NULL))
     ORDER BY o.id
  LOOP
    v_checked := v_checked + 1;
    v_share := (100 - w.warning_percent) / 100.0;
    IF w.response_breached IS NULL AND w.response_due_at IS NOT NULL THEN
      IF w.response_due_at <= p_now THEN
        UPDATE public.cmms_work_orders SET response_breached = TRUE
         WHERE id = (SELECT x.id FROM public.cmms_work_orders x
                      WHERE x.id = w.id AND x.response_breached IS NULL AND x.response_due_at <= p_now
                        AND x.sla_paused_at IS NULL AND x.status IN ('open', 'in_progress', 'on_hold')
                        FOR UPDATE SKIP LOCKED);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_response_breached := v_response_breached + v_rows;
      ELSIF public.cmms__sla_between(w.company_id, w.sla_calendar, p_now, w.response_due_at)
              <= w.sla_response_minutes * 60 * v_share THEN
        IF public.cmms__emit(w.company_id, 'sla.response_warning', w.id, NULL, NULL, NULL,
             jsonb_build_object('response_due_at', w.response_due_at, 'priority', w.priority), p_now,
             'sla.response_warning:' || w.id || ':' || EXTRACT(EPOCH FROM w.response_due_at)) THEN
          v_response_warned := v_response_warned + 1;
        END IF;
      END IF;
    END IF;
    IF w.restoration_breached IS NULL AND w.restoration_due_at IS NOT NULL THEN
      IF w.restoration_due_at <= p_now THEN
        UPDATE public.cmms_work_orders SET restoration_breached = TRUE
         WHERE id = (SELECT x.id FROM public.cmms_work_orders x
                      WHERE x.id = w.id AND x.restoration_breached IS NULL AND x.restoration_due_at <= p_now
                        AND x.sla_paused_at IS NULL AND x.status IN ('open', 'in_progress', 'on_hold')
                        FOR UPDATE SKIP LOCKED);
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        v_restoration_breached := v_restoration_breached + v_rows;
      ELSIF public.cmms__sla_between(w.company_id, w.sla_calendar, p_now, w.restoration_due_at)
              <= w.sla_restoration_minutes * 60 * v_share THEN
        IF public.cmms__emit(w.company_id, 'sla.restoration_warning', w.id, NULL, NULL, NULL,
             jsonb_build_object('restoration_due_at', w.restoration_due_at, 'priority', w.priority), p_now,
             'sla.restoration_warning:' || w.id || ':' || EXTRACT(EPOCH FROM w.restoration_due_at)) THEN
          v_restoration_warned := v_restoration_warned + 1;
        END IF;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('checked', v_checked,
    'response_breached', v_response_breached, 'restoration_breached', v_restoration_breached,
    'response_warnings', v_response_warned, 'restoration_warnings', v_restoration_warned);
END $$;

-- ---------------------------------------------------------------------
-- 9. Reading and saving the SLA settings
-- ---------------------------------------------------------------------
-- The four rules as they apply (the company's own or the default), the
-- working calendar and the time zone it is read in.
CREATE OR REPLACE FUNCTION public.cmms_sla_config(p_company_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'timezone', public.cmms__company_tz(p_company_id),
    'policies', (SELECT jsonb_agg(jsonb_build_object(
                          'priority', p.priority, 'response_minutes', (r).response_minutes,
                          'restoration_minutes', (r).restoration_minutes, 'calendar', (r).calendar,
                          'is_default', NOT EXISTS (SELECT 1 FROM public.cmms_sla_policies x
                                                     WHERE x.company_id = p_company_id AND x.priority = p.priority))
                        ORDER BY p.priority)
                   FROM unnest(ARRAY['P1', 'P2', 'P3', 'P4']) AS p(priority),
                        LATERAL (SELECT public.cmms__sla_policy(p_company_id, p.priority) AS r) one),
    'hours', COALESCE((SELECT jsonb_agg(jsonb_build_object('weekday', h.weekday,
                                'opens', to_char(h.opens, 'HH24:MI'), 'closes', to_char(h.closes, 'HH24:MI'))
                              ORDER BY h.weekday)
                         FROM public.cmms_sla_calendar_hours h WHERE h.company_id = p_company_id), '[]'::JSONB),
    'closures', COALESCE((SELECT jsonb_agg(jsonb_build_object('closed_on', x.closed_on, 'note', x.note)
                                 ORDER BY x.closed_on)
                            FROM public.cmms_sla_calendar_closures x WHERE x.company_id = p_company_id), '[]'::JSONB));
$$;

-- Saves any of the three parts; a part left NULL is not touched.
--   p_policies  [{ priority, response_minutes, restoration_minutes, calendar }]  (the listed priorities;
--               all four fields required)
--   p_hours     [{ weekday, opens, closes }]   replaces the whole week; [] = no calendar (24/7)
--   p_closures  [{ closed_on, note }]          replaces the whole list
-- Work orders already running keep the rule and due dates they started with.
CREATE OR REPLACE FUNCTION public.cmms_rpc_save_sla_config(
  p_company_id UUID, p_policies JSONB DEFAULT NULL, p_hours JSONB DEFAULT NULL, p_closures JSONB DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL, p_actor_employee_id UUID DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_replay JSONB;
  v_before JSONB;
  v_after JSONB;
  r RECORD;
  v_response INTEGER;
  v_restoration INTEGER;
BEGIN
  v_replay := public.cmms__idem_begin(p_company_id, p_idempotency_key, 'sla_config', p_actor_user_id,
    jsonb_build_array(p_policies, p_hours, p_closures, p_actor_employee_id));
  IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  -- One writer at a time per company.
  PERFORM 1 FROM public.companies c WHERE c.id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM public.cmms__fail('CMNF0', 'company not found');
  END IF;
  v_before := public.cmms_sla_config(p_company_id);

  -- Each check stands alone and nothing is cast before its shape is known,
  -- so bad input is always answered with CMVL0.
  IF p_policies IS NOT NULL THEN
    IF jsonb_typeof(p_policies) <> 'array' THEN
      PERFORM public.cmms__fail('CMVL0', 'policies must be a list');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_policies) e WHERE jsonb_typeof(e) <> 'object') THEN
      PERFORM public.cmms__fail('CMVL0', 'policies must be a list of rules');
    END IF;
    FOR r IN SELECT * FROM jsonb_to_recordset(p_policies)
               AS t(priority TEXT, response_minutes TEXT, restoration_minutes TEXT, calendar TEXT) LOOP
      IF r.priority IS NULL OR r.priority NOT IN ('P1', 'P2', 'P3', 'P4') THEN
        PERFORM public.cmms__fail('CMVL0', 'priority must be P1, P2, P3 or P4');
      END IF;
      IF r.calendar IS NULL OR r.calendar NOT IN ('24x7', 'business_hours') THEN
        PERFORM public.cmms__fail('CMVL0', 'calendar must be 24x7 or business_hours');
      END IF;
      -- Both targets are required: a rule saved here never switches a clock off.
      IF r.response_minutes IS NULL OR r.response_minutes !~ '^[0-9]{1,6}$'
         OR r.restoration_minutes IS NULL OR r.restoration_minutes !~ '^[0-9]{1,6}$' THEN
        PERFORM public.cmms__fail('CMVL0', 'both targets are required, in whole minutes');
      END IF;
      v_response := r.response_minutes::INTEGER;
      v_restoration := r.restoration_minutes::INTEGER;
      IF v_response NOT BETWEEN 1 AND 525600 OR v_restoration NOT BETWEEN 1 AND 525600 THEN
        PERFORM public.cmms__fail('CMVL0', 'targets must be between 1 minute and 1 year');
      END IF;
      IF v_response > v_restoration THEN
        PERFORM public.cmms__fail('CMVL0', 'the response target cannot be longer than the restoration target');
      END IF;
      INSERT INTO public.cmms_sla_policies
        (company_id, priority, response_minutes, restoration_minutes, calendar, updated_by)
      VALUES (p_company_id, r.priority, v_response, v_restoration, r.calendar, p_actor_user_id)
      ON CONFLICT (company_id, priority) DO UPDATE
        SET response_minutes = EXCLUDED.response_minutes, restoration_minutes = EXCLUDED.restoration_minutes,
            calendar = EXCLUDED.calendar, updated_by = EXCLUDED.updated_by, updated_at = NOW();
    END LOOP;
  END IF;

  IF p_hours IS NOT NULL THEN
    IF jsonb_typeof(p_hours) <> 'array' THEN
      PERFORM public.cmms__fail('CMVL0', 'hours must be a list');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_hours) e WHERE jsonb_typeof(e) <> 'object') THEN
      PERFORM public.cmms__fail('CMVL0', 'hours must be a list of working days');
    END IF;
    DELETE FROM public.cmms_sla_calendar_hours WHERE company_id = p_company_id;
    FOR r IN SELECT * FROM jsonb_to_recordset(p_hours) AS t(weekday TEXT, opens TEXT, closes TEXT) LOOP
      IF r.weekday IS NULL OR r.weekday !~ '^[0-6]$'
         OR r.opens IS NULL OR r.opens !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
         OR r.closes IS NULL OR r.closes !~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$' THEN
        PERFORM public.cmms__fail('CMVL0', 'each working day needs a weekday (0-6), opens and closes (HH:MM)');
      END IF;
      -- Only now are the two times known to be times.
      IF r.opens::TIME >= r.closes::TIME THEN
        PERFORM public.cmms__fail('CMVL0', 'a working day must open before it closes');
      END IF;
      BEGIN
        INSERT INTO public.cmms_sla_calendar_hours (company_id, weekday, opens, closes)
        VALUES (p_company_id, r.weekday::SMALLINT, r.opens::TIME, r.closes::TIME);
      EXCEPTION WHEN unique_violation THEN
        PERFORM public.cmms__fail('CMVL0', 'a weekday is listed twice');
      END;
    END LOOP;
  END IF;

  IF p_closures IS NOT NULL THEN
    IF jsonb_typeof(p_closures) <> 'array' THEN
      PERFORM public.cmms__fail('CMVL0', 'closures must be a list');
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_closures) e WHERE jsonb_typeof(e) <> 'object') THEN
      PERFORM public.cmms__fail('CMVL0', 'closures must be a list of days');
    END IF;
    DELETE FROM public.cmms_sla_calendar_closures WHERE company_id = p_company_id;
    FOR r IN SELECT * FROM jsonb_to_recordset(p_closures) AS t(closed_on TEXT, note TEXT) LOOP
      IF r.closed_on IS NULL OR r.closed_on !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR length(COALESCE(r.note, '')) > 200 THEN
        PERFORM public.cmms__fail('CMVL0', 'each closure needs a date (YYYY-MM-DD) and a note of at most 200 characters');
      END IF;
      BEGIN
        INSERT INTO public.cmms_sla_calendar_closures (company_id, closed_on, note)
        VALUES (p_company_id, r.closed_on::DATE, NULLIF(btrim(r.note), ''))
        ON CONFLICT (company_id, closed_on) DO NOTHING;
      EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
        PERFORM public.cmms__fail('CMVL0', 'a closure date is not a real date');
      END;
    END LOOP;
  END IF;

  v_after := public.cmms_sla_config(p_company_id);
  PERFORM public.cmms__audit(p_company_id, 'settings', NULL, NULL, 'sla_config',
    p_actor_user_id, p_actor_employee_id, NULL, v_before, v_after, p_idempotency_key);
  RETURN public.cmms__idem_finish(p_company_id, p_idempotency_key, v_after);
END $$;

-- ---------------------------------------------------------------------
-- 10. Housekeeping, row security and grants
-- ---------------------------------------------------------------------
DROP TRIGGER IF EXISTS cmms_sla_policies_updated_at ON public.cmms_sla_policies;
CREATE TRIGGER cmms_sla_policies_updated_at BEFORE UPDATE ON public.cmms_sla_policies
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['cmms_sla_policies', 'cmms_sla_calendar_hours', 'cmms_sla_calendar_closures', 'cmms_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_lock_company', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OF company_id ON public.%I FOR EACH ROW EXECUTE FUNCTION public.cmms_lock_company()',
                   t || '_lock_company', t);
    -- Nobody signed in reads or writes these directly: the API does, after its checks.
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO service_role', t);
  END LOOP;
END $$;
-- Events are written by the triggers and stamped by cmms_events_ack only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.cmms_events FROM service_role;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.cmms_sla_policies, public.cmms_sla_calendar_hours,
  public.cmms_sla_calendar_closures FROM service_role;

-- New functions default to PUBLIC EXECUTE in PostgreSQL: service role only,
-- and the internal helpers and trigger functions not even that.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public' AND p.proname IN (
              'cmms__sla_policy', 'cmms__company_tz', 'cmms__sla_uses_hours', 'cmms__sla_add', 'cmms__sla_between',
              'cmms__emit', 'cmms_events_guard', 'cmms_wo_sla', 'cmms_wo_sla_events', 'cmms_wo_holds_sla',
              'cmms_wo_holds_sla_credit',
              'cmms_wo_assignments_events',
              'cmms_events_ack', 'cmms_rpc_undo_assignment', 'cmms_rpc_remind_assignment', 'cmms_sla_sweep',
              'cmms_sla_config', 'cmms_rpc_save_sla_config')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    IF f::TEXT ~ '^(public\.)?(cmms_events_ack|cmms_rpc_undo_assignment|cmms_rpc_remind_assignment|cmms_sla_sweep|cmms_sla_config|cmms_rpc_save_sla_config)\(' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    ELSE
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM service_role', f);
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
