// =====================================================
// Names the screens show beside the ids
// =====================================================
// PostgREST embeds through the composite (company_id, id) foreign keys, so a
// name always comes from the same company as the row.

/** Request → its place, asset and fault type. */
export const REQUEST_NAMES =
  "location:cmms_locations!cmms_requests_location_fk(name), asset:cmms_assets!cmms_requests_asset_fk(name, asset_tag), trade:cmms_trades!cmms_requests_trade_fk(name)";

/** Work order → its place, asset (and whether it is running) and trade. */
export const WORK_ORDER_NAMES =
  "location:cmms_locations!cmms_work_orders_location_fk(name), asset:cmms_assets!cmms_work_orders_asset_fk(name, asset_tag, operational_status), trade:cmms_trades!cmms_work_orders_trade_fk(name)";

/** Work order → who is on it now (pending or accepted), with their names. */
export const WORK_ORDER_PEOPLE =
  "people:cmms_wo_assignments!cmms_wo_assignments_wo_fk(employee_id, assignment_role, status, employee:employees!cmms_wo_assignments_employee_fk(first_name, last_name))";
