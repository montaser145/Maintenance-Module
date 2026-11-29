// In-memory stand-in for the service-role Supabase client, for the
// maintenance routes: tables (select / insert / update / upsert / delete with
// the filters these routes use), rpc() answered by a test-supplied handler,
// and storage (signed upload / download URLs, remove). Every write, rpc call
// and removed file is recorded so tests can assert what happened — and what
// did not.

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export interface FakeWrite {
  table: string;
  op: "insert" | "update" | "upsert" | "delete";
  values: unknown;
}

/** Column defaults the database fills on insert (the ones the routes read back). */
const TABLE_DEFAULTS: Record<string, (n: number) => Row> = {
  cmms_requests: (n) => ({
    request_no: 100 + n,
    status: "new",
    version: 1,
    tracking_token: `track${"x".repeat(38)}${n}`,
  }),
};

export type RpcHandler = (name: string, args: Record<string, unknown>) => { data: unknown; error: unknown };

export interface FakeObject {
  name: string;
  id: string | null;
  created_at: string | null;
}

export function createFakeDb(
  seed: Record<string, Row[]>,
  rpcHandler?: RpcHandler,
  /** Storage listing by folder prefix ("" = the bucket root). */
  objects: Record<string, FakeObject[]> = {},
) {
  const tables: Record<string, Row[]> = {};
  for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));
  const writes: FakeWrite[] = [];
  const rpcCalls: { name: string; args: Record<string, unknown> }[] = [];
  const removed: string[] = [];
  /** Every table a query was started on, in order (reads and writes alike). */
  const touched: string[] = [];
  let seq = 0;

  function from(table: string) {
    touched.push(table);
    tables[table] ??= [];
    const filters: Filter[] = [];
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Row | Row[] | null = null;
    let conflictKeys: string[] = ["id"];
    let wantCount = false;
    let head = false;
    // A plain column list ("a, b") is projected like PostgREST does; "*" and
    // lists with embedded resources are returned whole.
    let projection: string[] | null = null;
    let limit: number | null = null;
    let offset = 0;
    const orders: [string, boolean][] = [];
    let ignoreDuplicates = false;

    const apply = () => {
      if (op === "insert" || op === "upsert") {
        const rows = (Array.isArray(payload) ? payload : [payload]) as Row[];
        writes.push({ table, op, values: payload });
        const out: Row[] = [];
        for (const r of rows) {
          const row: Row = {
            id: r.id ?? `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
            created_at: "2026-11-22T08:00:00.000Z",
            updated_at: "2026-11-22T08:00:00.000Z",
            ...(TABLE_DEFAULTS[table]?.(seq) ?? {}),
            ...r,
          };
          if (op === "upsert") {
            const i = tables[table].findIndex((x) => conflictKeys.every((k) => x[k] === row[k]));
            // ignoreDuplicates: an existing row is left exactly as it is.
            if (i >= 0) tables[table][i] = ignoreDuplicates ? tables[table][i] : { ...tables[table][i], ...r };
            else tables[table].push(row);
            out.push(i >= 0 ? tables[table][i] : row);
          } else {
            tables[table].push(row);
            out.push(row);
          }
        }
        const shaped = projection
          ? out.map((r) => Object.fromEntries((projection as string[]).filter((k) => k in r).map((k) => [k, r[k]])))
          : out;
        return { data: shaped, error: null, count: null };
      }
      let rows = tables[table].filter((r) => filters.every((f) => f(r)));
      if (op === "delete") {
        writes.push({ table, op, values: null });
        tables[table] = tables[table].filter((r) => !rows.includes(r));
        return { data: rows, error: null, count: null };
      }
      if (op === "update") {
        writes.push({ table, op, values: payload });
        for (const r of rows) Object.assign(r, payload, { updated_at: "2026-11-22T09:00:00.000Z" });
        return { data: rows, error: null, count: null };
      }
      for (const [col, asc] of [...orders].reverse()) {
        rows = [...rows].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
      }
      const count = rows.length;
      rows = rows.slice(offset, limit === null ? undefined : offset + limit);
      if (projection) {
        const keep = projection;
        rows = rows.map((r) => Object.fromEntries(keep.filter((k) => k in r).map((k) => [k, r[k]])));
      }
      return { data: head ? null : rows, error: null, count: wantCount ? count : null };
    };

    // A dotted column ("table.col") filters an embedded resource: not modelled.
    const col = (c: string) => (c.includes(".") ? null : c);

    // biome-ignore lint/suspicious/noExplicitAny: fluent test double
    const chain: any = {
      select(cols?: string, opts?: { count?: string; head?: boolean }) {
        if (cols && cols !== "*" && !cols.includes("(")) projection = cols.split(",").map((c) => c.trim());
        if (opts?.count) wantCount = true;
        if (opts?.head) head = true;
        return chain;
      },
      insert(values: Row | Row[]) {
        op = "insert";
        payload = values;
        return chain;
      },
      upsert(values: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
        op = "upsert";
        payload = values;
        if (opts?.onConflict) conflictKeys = opts.onConflict.split(",");
        ignoreDuplicates = opts?.ignoreDuplicates === true;
        return chain;
      },
      delete() {
        op = "delete";
        return chain;
      },
      update(values: Row) {
        op = "update";
        payload = values;
        return chain;
      },
      eq(c: string, v: unknown) {
        const k = col(c);
        if (k) filters.push((r) => r[k] === v);
        return chain;
      },
      ilike(c: string, v: string) {
        // Case-insensitive equality: the routes only use ilike for exact codes.
        filters.push((r) => String(r[c] ?? "").toLowerCase() === v.toLowerCase());
        return chain;
      },
      neq(c: string, v: unknown) {
        filters.push((r) => r[c] !== v);
        return chain;
      },
      is(c: string, v: unknown) {
        filters.push((r) => (r[c] ?? null) === v);
        return chain;
      },
      in(c: string, v: unknown[]) {
        filters.push((r) => v.includes(r[c]));
        return chain;
      },
      not(c: string, opName: string, v: string) {
        if (opName === "in") {
          const list = v.replace(/[()]/g, "").split(",");
          filters.push((r) => !list.includes(String(r[c])));
        }
        return chain;
      },
      overlaps(c: string, v: unknown[]) {
        filters.push((r) => ((r[c] as unknown[] | undefined) ?? []).some((x) => v.includes(x)));
        return chain;
      },
      lt(c: string, v: string) {
        filters.push((r) => String(r[c]) < v);
        return chain;
      },
      gte(c: string, v: string) {
        filters.push((r) => String(r[c]) >= v);
        return chain;
      },
      lte(c: string, v: string) {
        filters.push((r) => String(r[c]) <= v);
        return chain;
      },
      or() {
        return chain;
      },
      order(c: string, o?: { ascending?: boolean }) {
        orders.push([c, o?.ascending !== false]);
        return chain;
      },
      limit(n: number) {
        limit = n;
        return chain;
      },
      range(lo: number, hi: number) {
        offset = lo;
        limit = hi - lo + 1;
        return chain;
      },
      single: () => {
        const r = apply();
        const rows = (r.data as Row[] | null) ?? [];
        return Promise.resolve(
          rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: "not single" } },
        );
      },
      maybeSingle: () => {
        const r = apply();
        return Promise.resolve({ data: ((r.data as Row[] | null) ?? [])[0] ?? null, error: null });
      },
      // biome-ignore lint/suspicious/noThenProperty: awaitable like the real builder
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(apply()).then(resolve, reject),
    };
    return chain;
  }

  const rpc = async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args });
    if (name === "cmms_registry_write") {
      const table = String(args.target_table);
      const fields = { ...(args.fields as Row), company_id: args.c };
      if (table === "cmms_settings")
        return from(table).upsert(fields, { onConflict: "company_id" }).select("*").single();
      if (args.target)
        return from(table).update(fields).eq("company_id", args.c).eq("id", args.target).select("*").single();
      return from(table).insert(fields).select("*").single();
    }
    if (name === "cmms_field_queue")
      return {
        data: tables.cmms_wo_assignments.filter(
          (row) =>
            row.company_id === args.c &&
            row.employee_id === args.employee &&
            ["accepted", "pending"].includes(String(row.status)),
        ),
        error: null,
      };
    if (name === "cmms_done_today") return { data: 0, error: null };
    if (name.startsWith("cmms_provision_")) return provision(name, args);
    return Promise.resolve(rpcHandler ? rpcHandler(name, args) : { data: {}, error: null });
  };

  // ── Technician provisioning (migration 20261124000002), in memory ─────────
  // The same contract as the SQL functions (which have their own tests on a
  // real PostgreSQL — __tests__/postgres/wave2.sql): begin claims the
  // operation and makes the employee file, finish writes profile + team row +
  // audit event together, abort removes the file and the operation.
  // `rpcFail[name]` makes the next call of a function fail: with a `code` the
  // database refused (nothing happened); without one the outcome is unknown —
  // and with `after: true` the call DID happen before its answer was lost.
  const rpcFail: Record<string, { code?: string; message: string; after?: boolean } | undefined> = {};
  const ops = () => {
    tables.cmms_idempotency_keys ??= [];
    return tables.cmms_idempotency_keys;
  };
  const failed = (code: string, message: string) => ({ data: null, error: { code, message } });
  function provision(name: string, args: Record<string, unknown>) {
    const fail = rpcFail[name];
    if (fail) rpcFail[name] = undefined;
    if (fail && !fail.after) return { data: null, error: { code: fail.code, message: fail.message } };
    const answer = provisionStep(name, args);
    return fail ? { data: null, error: { code: fail.code, message: fail.message } } : answer;
  }
  function provisionStep(name: string, args: Record<string, unknown>) {
    const c = args.c as string;
    const k = args.k as string;
    const op = ops().find((o) => o.company_id === c && o.idempotency_key === k);
    const mine = op && op.operation === "provision_technician" && op.actor_user_id === args.actor;
    const isAdmin = () =>
      args.company_admin === true ||
      (tables.cmms_staff ?? []).some(
        (r) =>
          r.company_id === c &&
          r.employee_id === args.emp &&
          r.is_active !== false &&
          (r.roles as string[]).includes("cmms_admin"),
      );

    if (name === "cmms_provision_user") {
      if (!mine) return { data: null, error: null };
      const user = auth.users.find(
        (u) =>
          String(u.email).toLowerCase() === String(args.p_email).toLowerCase() &&
          (u.app_metadata as Row | undefined)?.cmms_provision_key === k,
      );
      return { data: user?.id ?? null, error: null };
    }

    if (name === "cmms_provision_begin") {
      if (!isAdmin()) return failed("CMFR0", "Staff administrator required");
      const person = args.p_person as Row;
      const hash = JSON.stringify(person);
      if (op) {
        if (!mine || op.payload_hash !== hash) return failed("CMIK0", "idempotency key already used");
        if (op.result) return { data: { ...(op.result as Row), resumed: true }, error: null };
      }
      const code = (person.employee_code as string | null) ?? null;
      tables.employees ??= [];
      if (
        code &&
        tables.employees.some(
          (e) => e.company_id === c && String(e.employee_code ?? "").toLowerCase() === code.toLowerCase(),
        )
      )
        return failed("23505", "This employee code is already in use");
      const employee = {
        id: crypto.randomUUID(),
        company_id: c,
        // The set_employee_code trigger gives a blank code the next number.
        employee_code: code ?? `EMP-${String(tables.employees.length + 1).padStart(4, "0")}`,
        first_name: person.first_name,
        last_name: person.last_name,
        email: person.email ?? null,
        hire_date: args.p_today,
        status: "active",
        tracks_attendance: false,
        requires_daily_report: false,
      };
      tables.employees.push(employee);
      const result = { stage: "employee", employee_id: employee.id, employee_code: employee.employee_code };
      ops().push({
        company_id: c,
        idempotency_key: k,
        operation: "provision_technician",
        actor_user_id: args.actor,
        payload_hash: hash,
        result,
      });
      return { data: result, error: null };
    }

    if (name === "cmms_provision_finish") {
      if (!isAdmin()) return failed("CMFR0", "Staff administrator required");
      if (!op || !mine || !op.result) return failed("CMNF0", "Unknown provisioning operation");
      const current = op.result as Row;
      if (current.stage === "done") return { data: { ...current, resumed: true }, error: null };
      const user = auth.users.find((u) => u.id === args.p_user);
      if ((user?.app_metadata as Row | undefined)?.cmms_provision_key !== k)
        return failed("CMVL0", "The sign-in does not belong to this operation");
      const staffFields = args.p_staff as Row;
      tables.profiles ??= [];
      tables.profiles = tables.profiles.filter((row) => row.id !== args.p_user);
      tables.profiles.push({ id: args.p_user, company_id: c, role: "employee", employee_id: current.employee_id });
      const staff = {
        id: crypto.randomUUID(),
        company_id: c,
        employee_id: current.employee_id,
        roles: staffFields.roles,
        scope_site_ids: staffFields.scope_site_ids,
        trade_ids: staffFields.trade_ids,
        created_by: args.actor,
        is_active: true,
      };
      tables.cmms_staff ??= [];
      tables.cmms_staff.push(staff);
      tables.cmms_audit_logs ??= [];
      tables.cmms_audit_logs.push({
        company_id: c,
        entity_type: "staff",
        entity_id: staff.id,
        action: "account_created",
        actor_user_id: args.actor,
        after: staff,
      });
      op.result = {
        stage: "done",
        employee_id: current.employee_id,
        employee_code: current.employee_code,
        staff_id: staff.id,
      };
      return { data: op.result, error: null };
    }

    if (name === "cmms_provision_abort") {
      if (!op) return { data: { aborted: false }, error: null };
      if (!mine) return failed("CMIK0", "idempotency key already used");
      const current = (op.result ?? {}) as Row;
      if (current.stage === "done") return failed("CMIS0", "The account was already created");
      tables.profiles = (tables.profiles ?? []).filter((row) => row.employee_id !== current.employee_id);
      tables.employees = (tables.employees ?? []).filter((row) => row.id !== current.employee_id);
      tables.cmms_idempotency_keys = ops().filter((row) => row !== op);
      tables.cmms_audit_logs ??= [];
      tables.cmms_audit_logs.push({
        company_id: c,
        entity_type: "staff",
        entity_id: current.employee_id,
        action: "account_aborted",
        actor_user_id: args.actor,
        reason: args.p_reason,
      });
      return { data: { aborted: true }, error: null };
    }
    return failed("42883", `unknown function ${name}`);
  }

  const DEFAULT_OBJECT_BYTES = 80_000;
  const objectInfo: Record<string, number | null | "missing"> = {};
  const storageFail = { remove: false };
  const storage = {
    from: (_bucket: string) => ({
      createSignedUploadUrl: (path: string) =>
        Promise.resolve({
          data: { token: "upload-token", signedUrl: `https://storage.test/upload/${path}` },
          error: null,
        }),
      createSignedUrl: (path: string, seconds: number) =>
        Promise.resolve({ data: { signedUrl: `https://storage.test/object/${path}?ttl=${seconds}` }, error: null }),
      list: (prefix: string, opts?: { limit?: number; offset?: number }) => {
        const all = objects[prefix] ?? [];
        const from = opts?.offset ?? 0;
        return Promise.resolve({ data: all.slice(from, from + (opts?.limit ?? 100)), error: null });
      },
      // The storage service's own record of an object. `objectInfo[path]`
      // sets what it answers: a size, `null` for "size unknown", or "missing".
      // Unset, an object is there with DEFAULT_OBJECT_BYTES.
      info: (path: string) => {
        const known = objectInfo[path];
        if (known === "missing") return Promise.resolve({ data: null, error: { message: "Object not found" } });
        if (known === null) return Promise.resolve({ data: { name: path }, error: null });
        return Promise.resolve({ data: { name: path, size: known ?? DEFAULT_OBJECT_BYTES }, error: null });
      },
      // `storageFail.remove` makes the next removal fail (the object stays).
      remove: (paths: string[]) => {
        if (storageFail.remove) {
          storageFail.remove = false;
          return Promise.resolve({ data: null, error: { message: "storage unavailable" } });
        }
        removed.push(...paths);
        return Promise.resolve({ data: null, error: null });
      },
    }),
  };

  // Supabase Auth admin, for the routes that make a sign-in. Users are kept
  // (an address can only be registered once, as in the real service).
  // `auth.failCreate` (a message) makes createUser refuse. `auth.fail[op]`
  // makes the next call of that operation fail: with a `status` Auth refused
  // (nothing happened); without one the outcome is unknown — and with
  // `after: true` the call DID happen before its answer was lost.
  type AuthOp = "createUser" | "updateUserById" | "deleteUser";
  const authCalls: { op: string; args: unknown[] }[] = [];
  const auth = {
    failCreate: null as string | null,
    fail: {} as Partial<Record<AuthOp, { message: string; status?: number; after?: boolean }>>,
    users: [] as Row[],
    admin: {
      createUser: (attrs: Record<string, unknown>) => {
        authCalls.push({ op: "createUser", args: [attrs] });
        const fail = auth.fail.createUser;
        auth.fail.createUser = undefined;
        if (auth.failCreate)
          return Promise.resolve({ data: { user: null }, error: { message: auth.failCreate, status: 422 } });
        if (fail && !fail.after) return Promise.resolve({ data: { user: null }, error: fail });
        if (auth.users.some((u) => String(u.email).toLowerCase() === String(attrs.email).toLowerCase()))
          return Promise.resolve({
            data: { user: null },
            error: { message: "A user with this email address has already been registered", status: 422 },
          });
        const user = { id: `user-${++seq}`, email: attrs.email, app_metadata: attrs.app_metadata };
        auth.users.push(user);
        if (fail) return Promise.resolve({ data: { user: null }, error: fail });
        return Promise.resolve({ data: { user: { id: user.id, email: attrs.email } }, error: null });
      },
      updateUserById: (id: string, attrs: Record<string, unknown>) => {
        authCalls.push({ op: "updateUserById", args: [id, attrs] });
        const fail = auth.fail.updateUserById;
        auth.fail.updateUserById = undefined;
        if (fail) return Promise.resolve({ data: { user: null }, error: fail });
        return Promise.resolve({ data: { user: { id } }, error: null });
      },
      deleteUser: (id: string) => {
        authCalls.push({ op: "deleteUser", args: [id] });
        const fail = auth.fail.deleteUser;
        auth.fail.deleteUser = undefined;
        if (fail) return Promise.resolve({ data: null, error: fail });
        auth.users = auth.users.filter((u) => u.id !== id);
        return Promise.resolve({ data: null, error: null });
      },
    },
  };

  return {
    client: { from, rpc, storage, auth },
    tables,
    writes,
    rpcCalls,
    removed,
    touched,
    auth,
    authCalls,
    rpcFail,
    objectInfo,
    storageFail,
  };
}
