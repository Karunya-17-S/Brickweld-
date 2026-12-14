import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const configError = !url || !key
  ? "Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY. Copy .env.example to .env and fill in your Supabase project values."
  : null;

export const supabase = createClient(url ?? "http://localhost", key ?? "missing", {
  auth: { persistSession: true, autoRefreshToken: true },
});

/** Turns Postgres / Supabase errors into a sentence a user can act on. */
/**
 * Every database rule has its own plain message, so a failed save says exactly what to fix
 * (the old catch-all "One of the values is not allowed" hid the real reason).
 */
const RULES: Record<string, string> = {
  // sales
  sales_expiry_chk: "Expiry date is before the quote date. Pick an expiry date on or after the quote date.",
  sales_due_chk: "Due date is before the invoice date. Pick a due date on or after the invoice date.",
  sales_docs_total_check: "The total cannot be below zero — check the Adjustment / round-off amount.",
  sales_docs_place_of_supply_check: "Choose the place of supply (state).",
  sales_status_chk: "That status is not allowed for this document.",
  sales_doc_items_qty_check: "Quantity must be more than 0 on every item line.",
  sales_doc_items_rate_check: "Rate cannot be negative on an item line.",
  sales_doc_items_discount_percent_check: "Discount must be between 0% and 100%.",
  sales_doc_items_gst_percent_check: "GST rate must be between 0% and 28%.",
  sales_doc_items_name_check: "Every item line needs an item name (first line of the item box).",
  sales_items_name_check: "Give the item a name.", sales_items_rate_check: "Selling price cannot be negative.",
  sales_items_gst_percent_check: "GST rate must be between 0% and 28%.",
  invoice_payments_amount_check: "Amount applied to an invoice must be more than 0.",
  // customers / parties
  parties_name_check: "Give the party a name.", parties_pos_chk: "Choose a valid place of supply (state).",
  parties_terms_chk: "Choose valid payment terms.", parties_gst_treat_chk: "Choose a valid GST treatment.",
  // money
  transactions_amount_check: "Amount must be more than 0.",
  txn_required_links: "Fill in the required links (customer / project, supplier, worker or category) for this entry.",
  txn_direction_matches: "This type of entry cannot be money in / money out — choose the right entry type.",
  txn_tds_chk: "TDS can only be entered on a payment received from a customer, and cannot be negative.",
  payment_allocations_amount_check: "Amount applied to a bill must be more than 0.",
  bills_total_check: "Bill total cannot be below zero.", bills_retention_check: "Retention cannot be negative.",
  bills_other_deductions_check: "Deductions cannot be negative.",
  bill_items_qty_check: "Quantity must be more than 0 on every bill line.", bill_items_rate_check: "Rate cannot be negative.",
  bill_items_gst_percent_check: "GST rate must be between 0% and 28%.",
  expense_items_qty_check: "Quantity must be more than 0 on every expense line.", expense_items_rate_check: "Rate cannot be negative.",
  expense_items_gst_percent_check: "GST rate must be between 0% and 28%.", expense_items_description_check: "Every expense line needs an item name.",
  cash_counts_counted_check: "Counted cash cannot be negative.",
  // purchase
  po_items_qty_check: "Quantity must be more than 0 on every PO line.", po_items_rate_check: "Rate cannot be negative.",
  po_items_gst_percent_check: "GST rate must be between 0% and 28%.", grn_items_qty_check: "Received quantity must be more than 0.",
  material_request_items_qty_check: "Quantity must be more than 0 on every indent line.",
  work_orders_amount_check: "Work order amount must be more than 0.", work_orders_retention_percent_check: "Retention must be between 0% and 20%.",
  // labour
  attendance_day_value_check: "A day can only be 0, ½, 1, 1.5 or 2.",
  employee_rates_rate_check: "Wage rate must be more than 0.", wage_adjustments_amount_check: "Amount must be more than 0.",
  employees_code_check: "Give the worker a code.", employees_name_check: "Give the worker a name.", teams_name_check: "Give the team a name.",
  // projects & settings
  projects_name_check: "Give the project a name.", projects_progress_check: "Progress must be between 0 and 100%.",
  project_financials_contract_value_check: "Contract value cannot be negative.", project_variations_amount_check: "Variation amount cannot be 0.",
  company_settings_monthly_divisor_check: "Days in a month (for monthly staff) must be more than 0.",
  cs_digits_chk: "Digits in the number must be between 1 and 8.", cs_next_chk: "Next number must be 1 or more.",
  cs_logo_chk: "Logo image is too big — use one under 400 KB.", cs_sign_chk: "Signature image is too big — use one under 280 KB.",
  cs_state_chk: "Choose the company's state.",
};
const UNIQUE: Record<string, string> = {
  sales_docs_no_uq: "That quote / sales order / invoice number is already used. Leave the number empty for the next one, or type another.",
  sales_items_name_uq: "An item with this name already exists.",
  parties_name_uq: "A party with this name already exists.",
  employees_code_uq: "Another worker already has this code.",
  projects_code_uq: "Another project already has this code.",
  attendance_emp_day_site_uq: "This worker already has an entry at that site on that day — edit that entry instead.",
  teams_name_uq: "A team with this name already exists.", materials_uq: "A material with this name already exists.",
  expense_categories_uq: "A category with this name already exists.", job_types_uq: "A job type with this name already exists.",
  money_accounts_uq: "An account with this name already exists.", cash_counts_uq: "A cash count already exists for this account and date.",
  bills_grn_uq: "A bill already exists for this goods receipt.", employee_rates_employee_id_effective_from_key: "A rate already starts on that date for this worker.",
};

export function friendlyError(e: unknown): string {
  const err = e as { message?: string; code?: string; details?: string } | null;
  const msg = err?.message ?? String(e ?? "Something went wrong");
  if ((e as { userFacing?: boolean } | null)?.userFacing) return msg;
  const rule = /constraint "([^"]+)"/.exec(msg)?.[1];
  if (err?.code === "23505" || /duplicate key/i.test(msg)) return (rule && UNIQUE[rule]) || "This already exists (same name / number / date). Use a different value or edit the existing record.";
  if (err?.code === "42501" || /row-level security|permission denied/i.test(msg)) return "You don't have permission to do this.";
  if (/violates check constraint/i.test(msg)) return (rule && RULES[rule]) || `One of the values is not allowed (rule: ${rule ?? "unknown"}). Please send this message to support.`;
  if (/violates foreign key/i.test(msg)) return "A linked record is missing or was deleted.";
  if (/violates not-null/i.test(msg)) { const col = /column "([^"]+)"/.exec(msg)?.[1]; return col ? `Please fill in: ${col.replace(/_id$/, "").replace(/_/g, " ")}.` : "Please fill in all required fields."; }
  if (/invalid input syntax for type (numeric|integer)/i.test(msg)) return "A number field has text in it — check the amounts and quantities.";
  if (/invalid input syntax for type date|date\/time field value out of range/i.test(msg)) return "A date is not valid — pick it again from the calendar.";
  if (/Failed to fetch|NetworkError/i.test(msg)) return "Can't reach the server. Check your internet connection.";
  return msg.replace(/^ERROR:\s*/i, "");
}
