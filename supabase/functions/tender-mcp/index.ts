// Tender FMS MCP server (Supabase Edge Function).
// claude.ai talks to this; this is the ONLY writer of the database (service role).
//
// URL:  https://<project-ref>.supabase.co/functions/v1/tender-mcp/<MCP_SECRET>/mcp
// Secret: set the Edge Function secret MCP_SECRET (long random string).
//
// Guarantees enforced here (not left to the model):
//  * every quote is checked against the stored page text (quote_verified)
//  * a corrigendum amendment supersedes the old requirement, it never overwrites it
//  * every write is logged in activity_log

import { Hono } from "hono";
import { McpServer, StreamableHttpTransport } from "mcp-lite";
import { z } from "zod";
import { createClient } from "@supabase/supabase-js";

const FUNCTION_NAME = "tender-mcp";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

// ----------------------------------------------------------------------------
// helpers
// ----------------------------------------------------------------------------
// deno-lint-ignore no-explicit-any
type Json = any;

const text = (value: unknown) => ({
  content: [{
    type: "text" as const,
    text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
  }],
});

function fail(message: string, detail?: unknown) {
  return {
    isError: true,
    content: [{
      type: "text" as const,
      text: detail === undefined ? message : `${message}\n${JSON.stringify(detail, null, 2)}`,
    }],
  };
}

// letters+digits only, so pdf spacing / smart quotes / dashes do not matter
const squash = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");

const ist = (v?: string | null) =>
  v
    ? new Date(v).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true,
    }) + " IST"
    : "-";
const inr = (n?: number | string | null) =>
  n === null || n === undefined || n === "" ? "-" : "Rs " + Number(n).toLocaleString("en-IN");
const shorten = (s: string | null | undefined, n = 220) =>
  !s ? "" : s.length > n ? s.slice(0, n - 1) + "…" : s;

async function logActivity(tool: string, tenderId: string | null, summary: string, payload?: Json) {
  await db.from("activity_log").insert({
    actor: "claude",
    tool,
    tender_id: tenderId,
    summary,
    payload: payload ?? null,
  });
}

async function tenderExists(tenderId: string) {
  const { data } = await db.from("tenders").select("id").eq("id", tenderId).maybeSingle();
  return !!data;
}

/** latest file of a role for a tender */
async function latestFile(tenderId: string, role: string) {
  const { data } = await db.from("tender_files")
    .select("id, file_name, role")
    .eq("tender_id", tenderId).eq("role", role)
    .order("created_at", { ascending: false }).limit(1);
  return data?.[0] ?? null;
}

/** Is `quote` really on the page text of this file? page = physical PDF page (1-based). */
async function verifyQuote(fileId: string | null, page: number | null | undefined, quote: string | null | undefined) {
  if (!fileId || !quote) return { verified: false, page: page ?? null };
  const q = squash(quote);
  if (q.length < 12) return { verified: false, page: page ?? null };
  if (page) {
    const { data } = await db.from("document_pages").select("content")
      .eq("file_id", fileId).eq("page_number", page).maybeSingle();
    if (data && squash(data.content).includes(q)) return { verified: true, page };
  }
  // not on the cited page -> look on every page of the file (and correct the page number)
  const { data: pages } = await db.from("document_pages").select("page_number, content")
    .eq("file_id", fileId).order("page_number");
  for (const p of pages ?? []) {
    if (squash(p.content).includes(q)) return { verified: true, page: p.page_number as number };
  }
  return { verified: false, page: page ?? null };
}

// ----------------------------------------------------------------------------
// schemas
// ----------------------------------------------------------------------------
const Level = z.enum(["mandatory", "required", "conditional", "info"]);
const ReqKind = z.enum([
  "turnover", "experience", "net_worth", "technical", "other_document",
  "emd", "tender_fee", "sample_display", "equipment", "document_to_carry",
  "bid_validity", "other",
]);

const RequirementItem = z.object({
  kind: ReqKind,
  label: z.string().describe("short name, e.g. 'Average annual turnover'"),
  requirement_text: z.string().describe("the requirement in the tender's own words (effective wording)"),
  package_code: z.string().optional().describe("omit when it applies to the whole tender"),
  value_inr: z.number().optional().describe("rupees, e.g. 25000000 for Rs 2.5 Cr"),
  value_json: z.record(z.string(), z.any()).optional().describe("years, kWp, counts, specs ..."),
  level: Level.optional(),
  is_criterion: z.boolean().optional().describe("false for a format/condition rule with no pass-fail figure (e.g. 'certificate must be on CREDA letterhead'); default true"),
  source: z.enum(["tender", "corrigendum"]).optional().describe("which document says this (default tender)"),
  corrigendum_number: z.string().optional().describe("e.g. 'Corrigendum-1' when source is corrigendum"),
  page_number: z.number().int().positive().optional().describe("PHYSICAL pdf page number"),
  clause_ref: z.string().optional(),
  quote: z.string().optional().describe("verbatim text copied from that page"),
  supersedes_id: z.string().optional().describe("id of the requirement this one amends (corrigendum)"),
});

// ----------------------------------------------------------------------------
// server + tools
// ----------------------------------------------------------------------------
const mcp = new McpServer({
  name: "tender-fms",
  version: "0.1.0",
  schemaAdapter: (schema) => z.toJSONSchema(schema as z.ZodType),
});

// ---- reading ---------------------------------------------------------------
mcp.tool("get_playbook", {
  description:
    "ALWAYS call this before doing a stage. Returns the rules you must follow for that stage. " +
    "stage_key: tender_details | eligibility | sample | emd | documents | portal_upload | submit | technical_open | financial_open | negotiation | work_order | general",
  inputSchema: z.object({ stage_key: z.string() }),
  handler: async ({ stage_key }: { stage_key: string }) => {
    const { data, error } = await db.from("playbook").select("stage_key, version, instructions")
      .in("stage_key", [stage_key, "general"])
      .eq("is_active", true).order("version", { ascending: false });
    if (error) return fail(error.message);
    const general = data?.find((r) => r.stage_key === "general") ?? null;
    const stage = stage_key === "general" ? null : data?.find((r) => r.stage_key === stage_key) ?? null;
    if (stage_key !== "general" && !stage) return fail(`No playbook for stage '${stage_key}'.`);
    return text({ general_rules: general?.instructions ?? null, stage });
  },
});

mcp.tool("get_dashboard", {
  description: "All tenders with stage, deadline, missing documents and eligibility status. Use for 'what is pending'.",
  inputSchema: z.object({}),
  handler: async () => {
    const { data, error } = await db.from("v_dashboard").select("*").order("bid_due_at", { ascending: true });
    if (error) return fail(error.message);
    return text(data);
  },
});

mcp.tool("get_deadlines", {
  description: "Upcoming bid due dates, pre-bid meetings and sample display events, soonest first.",
  inputSchema: z.object({ within_days: z.number().int().positive().optional() }),
  handler: async ({ within_days }: { within_days?: number }) => {
    let q = db.from("v_deadlines").select("*").gte("at", new Date().toISOString()).order("at");
    if (within_days) {
      q = q.lte("at", new Date(Date.now() + within_days * 86400000).toISOString());
    }
    const { data, error } = await q;
    if (error) return fail(error.message);
    return text(data);
  },
});

mcp.tool("get_tender_overview", {
  description:
    "Everything saved for one tender: details, packages, files, corrigenda + changes, effective requirements, " +
    "eligibility results and summary, required documents, sample events/items, EMD, letters (titles), stage progress.",
  inputSchema: z.object({ tender_id: z.string() }),
  handler: async ({ tender_id }: { tender_id: string }) => {
    const [t, pk, fl, cg, rq, el, es, rd, se, si, em, lt, sp] = await Promise.all([
      db.from("tenders").select("*").eq("id", tender_id).maybeSingle(),
      db.from("tender_packages").select("*").eq("tender_id", tender_id).order("code"),
      db.from("tender_files").select("id, role, file_name, page_count, pages_loaded, status").eq("tender_id", tender_id),
      db.from("corrigenda").select("*, corrigendum_changes(*)").eq("tender_id", tender_id).order("number"),
      db.from("tender_requirements").select("*").eq("tender_id", tender_id).eq("is_effective", true).order("kind"),
      db.from("eligibility_results").select("*").eq("tender_id", tender_id),
      db.from("v_eligibility_summary").select("*").eq("tender_id", tender_id),
      db.from("required_documents").select("*").eq("tender_id", tender_id).order("seq"),
      db.from("sample_events").select("*").eq("tender_id", tender_id),
      db.from("sample_carry_items").select("*").eq("tender_id", tender_id),
      db.from("emd_payments").select("*").eq("tender_id", tender_id).maybeSingle(),
      db.from("generated_letters").select("id, kind, title, version, status, created_at").eq("tender_id", tender_id),
      db.from("stage_progress").select("*").eq("tender_id", tender_id),
    ]);
    if (!t.data) return fail(`Tender '${tender_id}' not found. Use create_tender first.`);
    return text({
      tender: t.data, packages: pk.data, files: fl.data, corrigenda: cg.data,
      requirements: rq.data, eligibility_results: el.data, eligibility_summary: es.data,
      required_documents: rd.data, sample_events: se.data, sample_carry_items: si.data,
      emd: em.data, letters: lt.data, stage_progress: sp.data,
    });
  },
});

mcp.tool("get_requirement_history", {
  description:
    "Original vs corrigendum-amended view of the requirements. One row per effective requirement: " +
    "original wording/figure/page/quote, the amended (effective) wording/figure/page/quote, which corrigendum " +
    "amended it, and the full list of earlier versions. Use it to show 'what the tender said, what the " +
    "corrigendum changed, what is in force now'. only_amended=true hides requirements nobody changed.",
  inputSchema: z.object({
    tender_id: z.string(),
    kind: ReqKind.optional(),
    only_amended: z.boolean().optional(),
  }),
  handler: async ({ tender_id, kind, only_amended }: { tender_id: string; kind?: string; only_amended?: boolean }) => {
    let q = db.from("v_requirement_history").select("*").eq("tender_id", tender_id).order("kind").order("package_code");
    if (kind) q = q.eq("kind", kind);
    if (only_amended) q = q.eq("is_amended", true);
    const { data, error } = await q;
    if (error) return fail(error.message);
    return text(data);
  },
});

mcp.tool("get_final_package", {
  description:
    "Complete report for ONE tender in a single call: key dates, what the tender requires (with corrigendum " +
    "amendments), eligibility verdicts, document checklist status, sample display + items to carry, EMD and fee, " +
    "drafted letters (full text), stage progress, and a computed list of ACTION ITEMS (what is still open). " +
    "Show report_markdown to the user as is; use action_items for 'what should I do next'. " +
    "Times are already converted to India time.",
  inputSchema: z.object({ tender_id: z.string() }),
  handler: async ({ tender_id }: { tender_id: string }) => {
    const [t, pk, fl, cg, rq, rh, el, rd, se, si, em, lt, sp, cd] = await Promise.all([
      db.from("tenders").select("*").eq("id", tender_id).maybeSingle(),
      db.from("tender_packages").select("*").eq("tender_id", tender_id).order("code"),
      db.from("tender_files").select("role, file_name, page_count, pages_loaded, status").eq("tender_id", tender_id),
      db.from("corrigenda").select("*, corrigendum_changes(*)").eq("tender_id", tender_id).order("number"),
      db.from("tender_requirements").select("*").eq("tender_id", tender_id).eq("is_effective", true).order("kind"),
      db.from("v_requirement_history").select("*").eq("tender_id", tender_id).eq("is_amended", true),
      db.from("eligibility_results").select("*").eq("tender_id", tender_id),
      db.from("required_documents").select("*").eq("tender_id", tender_id).order("seq"),
      db.from("sample_events").select("*").eq("tender_id", tender_id).order("starts_at"),
      db.from("sample_carry_items").select("*").eq("tender_id", tender_id),
      db.from("emd_payments").select("*").eq("tender_id", tender_id).maybeSingle(),
      db.from("generated_letters").select("*").eq("tender_id", tender_id).order("version", { ascending: false }),
      db.from("stage_progress").select("*").eq("tender_id", tender_id),
      db.from("company_documents").select("id, title"),
    ]);
    if (!t.data) return fail(`Tender '${tender_id}' not found.`);
    const T = t.data as Json;
    const reqs = (rq.data ?? []) as Json[];
    const reqById = new Map(reqs.map((r) => [r.id, r]));
    const elig = (el.data ?? []) as Json[];
    const docs = (rd.data ?? []) as Json[];
    const events = (se.data ?? []) as Json[];
    const items = (si.data ?? []) as Json[];
    const emd = em.data as Json | null;
    const docTitle = new Map(((cd.data ?? []) as Json[]).map((d) => [d.id, d.title]));
    const latestLetters = new Map<string, Json>();
    for (const l of (lt.data ?? []) as Json[]) if (!latestLetters.has(l.kind)) latestLetters.set(l.kind, l);
    const now = Date.now();
    const daysTo = (v?: string | null) => v ? Math.ceil((new Date(v).getTime() - now) / 86400000) : null;
    const left = (v?: string | null) => {
      const d = daysTo(v);
      return d === null ? "" : d < 0 ? ` (PASSED ${-d} day(s) ago)` : d === 0 ? " (TODAY)" : ` (${d} day(s) left)`;
    };

    // ---- action items ----------------------------------------------------
    const actions: { priority: "high" | "medium" | "low"; area: string; item: string }[] = [];
    const add = (priority: "high" | "medium" | "low", area: string, item: string) => actions.push({ priority, area, item });

    for (const r of reqs) {
      if (["turnover", "experience", "net_worth", "technical"].includes(r.kind)) {
        const e = elig.find((x) => x.requirement_id === r.id);
        if (!e) add("high", "Eligibility", `Not checked yet: ${r.label}`);
        else if (e.status === "Fail") add("high", "Eligibility", `FAIL - ${r.label}: ${shorten(e.reasoning)}`);
        else if (e.status !== "Pass") add(r.is_criterion === false ? "low" : "high", "Eligibility", `${e.status} - ${r.label}: ${shorten(e.reasoning)}`);
      }
      if (r.quote && !r.quote_verified) add("medium", "Verification", `Quote not verified against stored pages: ${r.label} (page ${r.page_number ?? "?"})`);
    }
    const mandatoryOpen = docs.filter((d) => d.level === "mandatory" && d.status !== "Ready" && d.status !== "Not Applicable");
    for (const d of mandatoryOpen) add("high", "Documents", `${d.status}: #${d.seq ?? ""} ${d.name}`);
    for (const d of docs.filter((x) => x.level !== "mandatory" && x.status === "Missing")) {
      add("medium", "Documents", `Missing (${d.level}): #${d.seq ?? ""} ${d.name}`);
    }
    if (!emd || emd.emd_amount_inr == null) add("high", "EMD", "EMD amount not recorded");
    if (emd && emd.fee_applicable === null) add("medium", "EMD", "Tender fee: not yet determined (applicable or not?)");
    if (emd && emd.emd_amount_inr != null && !emd.utr_number) add("medium", "EMD", "EMD payment not done / UTR not recorded");
    const sampleEv = events.find((e) => e.event_type === "sample_display");
    if (sampleEv) {
      if (items.some((i) => !i.ready)) add("medium", "Sample", `${items.filter((i) => !i.ready).length} item(s) to carry not marked ready`);
      if (!items.some((i) => i.item_type === "equipment")) add("medium", "Sample", "Equipment to carry (with specs) not recorded yet");
      if (!latestLetters.has("maf")) add("medium", "Sample", "MAF not drafted");
      if (!latestLetters.has("consent_letter")) add("medium", "Sample", "Consent Letter not drafted");
    }
    for (const f of (fl.data ?? []) as Json[]) {
      if (f.page_count && f.pages_loaded < f.page_count) {
        add("low", "Verification", `${f.file_name}: only ${f.pages_loaded} of ${f.page_count} pages stored; quotes can be verified only for stored pages`);
      }
    }
    const dueD = daysTo(T.bid_due_at);
    if (dueD !== null && dueD >= 0 && dueD <= 7) add("high", "Deadline", `Bid due ${ist(T.bid_due_at)}${left(T.bid_due_at)}`);
    if (dueD !== null && dueD < 0) add("low", "Deadline", `Bid due date has passed: ${ist(T.bid_due_at)}`);
    const rank = { high: 0, medium: 1, low: 2 } as Record<string, number>;
    actions.sort((a, b) => rank[a.priority] - rank[b.priority]);

    // ---- markdown report -----------------------------------------------------
    const L: string[] = [];
    L.push(`# Tender report: ${T.id}`, `**${T.title}**`, "");
    L.push(`- Authority: ${T.authority ?? "-"} | Department: ${T.department ?? "-"} | State: ${T.state ?? "-"}`);
    L.push(`- Type: ${T.tender_type ?? "-"} | Estimated value: ${inr(T.estimated_value_inr)} | Bid validity: ${T.bid_validity_days ?? "-"} days`);
    L.push(`- Current stage: **${T.current_stage}** | Status: ${T.status}`);
    L.push(`- Bid due: **${ist(T.bid_due_at)}**${left(T.bid_due_at)}`);
    L.push(`- Pre-bid meeting: ${ist(T.pre_bid_at)}${left(T.pre_bid_at)}`);
    for (const e of events.filter((x) => x.event_type === "sample_display")) {
      L.push(`- **Sample display: ${ist(e.starts_at)} to ${ist(e.ends_at)} at ${e.location ?? "-"}**${left(e.starts_at)}`);
    }
    if (pk.data?.length) {
      L.push("", "## Packages / categories");
      for (const p of pk.data as Json[]) L.push(`- ${p.code}: ${p.description ?? ""} ${p.capacity ? "(" + p.capacity + ")" : ""}${p.selected ? "" : " - not bidding"}`);
    }
    if (cg.data?.length) {
      L.push("", "## Corrigenda");
      for (const c of cg.data as Json[]) {
        L.push(`### ${c.number} (${c.issue_date ?? "date n/a"})`, c.overview ?? "");
        for (const ch of (c.corrigendum_changes ?? []) as Json[]) {
          L.push(`- ${ch.is_critical ? "**" : ""}${ch.topic}${ch.is_critical ? "**" : ""}: ${ch.old_value ?? "-"} -> ${ch.new_value ?? "-"} (p.${ch.page_number ?? "?"})`);
        }
      }
    }
    if (rh.data?.length) {
      L.push("", "## Requirements changed by corrigendum (original vs in force)");
      for (const h of rh.data as Json[]) {
        L.push(`### ${h.label}${h.package_code ? " [" + h.package_code + "]" : ""} - amended by ${h.amended_by ?? "corrigendum"}`);
        L.push(`- Original (tender p.${h.original_page ?? "?"}): ${shorten(h.original_text, 400)}`);
        L.push(`- In force (${h.effective_source} p.${h.effective_page ?? "?"}): ${shorten(h.effective_text, 400)}`);
      }
    }
    L.push("", "## Eligibility");
    L.push("| Requirement | Pkg | Required | Our value | Status | Page |", "|---|---|---|---|---|---|");
    for (const r of reqs.filter((x) => ["turnover", "experience", "net_worth", "technical"].includes(x.kind))) {
      const e = elig.find((x) => x.requirement_id === r.id);
      const need = r.value_inr != null ? inr(r.value_inr) : shorten(r.requirement_text, 90);
      L.push(`| ${r.label} | ${r.package_code ?? "all"} | ${need} | ${e?.our_value ? shorten(e.our_value, 80) : "-"} | **${e?.status ?? "Not checked"}** | ${r.page_number ?? "-"}${r.quote_verified ? "" : " (unverified)"} |`);
    }
    L.push("", `## Document checklist (${docs.filter((d) => d.status === "Ready").length} ready / ${docs.length})`);
    L.push("| # | Document | Level | Status | Page |", "|---|---|---|---|---|");
    for (const d of docs) {
      const proof = d.company_document_id ? ` - ${shorten(docTitle.get(d.company_document_id) ?? "", 60)}` : "";
      L.push(`| ${d.seq ?? ""} | ${d.name} | ${d.level} | ${d.status}${proof} | ${d.page_number ?? "-"} |`);
    }
    if (events.length || items.length) {
      L.push("", "## Sample display and items to carry");
      for (const e of events) L.push(`- ${e.event_type}: ${ist(e.starts_at)} - ${ist(e.ends_at)}, ${e.location ?? "-"}`);
      for (const i of items) L.push(`- [${i.ready ? "x" : " "}] (${i.item_type}) ${i.name}${i.specification ? " - " + shorten(i.specification, 160) : ""}${i.is_mandatory ? " [mandatory]" : ""}`);
    }
    L.push("", "## EMD and tender fee");
    L.push(`- EMD: ${inr(emd?.emd_amount_inr)} | Tender fee: ${emd?.fee_applicable === false ? "not applicable" : emd?.fee_applicable === true ? inr(emd?.fee_amount_inr) : "not determined"}`);
    L.push(`- Payment: UTR ${emd?.utr_number ?? "pending"}${emd?.payment_date ? ", date " + emd.payment_date : ""}`);
    if (latestLetters.size) {
      L.push("", "## Letters drafted");
      for (const l of latestLetters.values()) L.push(`- ${l.title} (${l.kind}) v${l.version} - ${l.status}`);
    }
    L.push("", "## Stage progress");
    for (const s of (sp.data ?? []) as Json[]) L.push(`- ${s.stage_key}: ${s.status}${s.actual_date ? " (" + s.actual_date + ")" : ""}${s.remarks ? " - " + shorten(s.remarks, 100) : ""}`);
    L.push("", "## ACTION ITEMS (what is still open)");
    if (!actions.length) L.push("- Nothing open.");
    for (const a of actions) L.push(`- [${a.priority.toUpperCase()}] ${a.area}: ${a.item}`);

    return text({
      report_markdown: L.join("\n"),
      action_items: actions,
      readiness: {
        eligibility_pass: elig.filter((e) => e.status === "Pass").length,
        eligibility_total_checks: reqs.filter((x) => ["turnover", "experience", "net_worth", "technical"].includes(x.kind)).length,
        checklist_ready: docs.filter((d) => d.status === "Ready").length,
        checklist_total: docs.length,
        mandatory_documents_open: mandatoryOpen.length,
        high_priority_actions: actions.filter((a) => a.priority === "high").length,
      },
      letters: [...latestLetters.values()].map((l) => ({ kind: l.kind, title: l.title, version: l.version, status: l.status, body: l.body })),
    });
  },
});

mcp.tool("get_company_profile", {
  description: "Our (bidder's) company details, bank accounts and proof documents (turnover, experience certificates ...). Use as evidence for eligibility.",
  inputSchema: z.object({}),
  handler: async () => {
    const [p, b, d] = await Promise.all([
      db.from("company_profile").select("*").maybeSingle(),
      db.from("bank_accounts").select("*"),
      db.from("company_documents").select("*").order("doc_type").order("financial_year"),
    ]);
    return text({ profile: p.data, bank_accounts: b.data, documents: d.data });
  },
});

mcp.tool("get_letter", {
  description: "Full text of a generated letter (latest version unless version given).",
  inputSchema: z.object({ tender_id: z.string(), kind: z.string(), version: z.number().int().optional() }),
  handler: async ({ tender_id, kind, version }: { tender_id: string; kind: string; version?: number }) => {
    let q = db.from("generated_letters").select("*").eq("tender_id", tender_id).eq("kind", kind);
    q = version ? q.eq("version", version) : q;
    const { data } = await q.order("version", { ascending: false }).limit(1);
    return data?.[0] ? text(data[0]) : fail("No such letter");
  },
});

mcp.tool("search_pages", {
  description:
    "Search the stored page text of a tender's documents (keyword). Returns page numbers and snippets. " +
    "Use it to find the exact page for a quote.",
  inputSchema: z.object({
    tender_id: z.string(),
    query: z.string(),
    role: z.enum(["tender", "corrigendum", "bidder", "other"]).optional(),
    limit: z.number().int().positive().max(20).optional(),
  }),
  handler: async ({ tender_id, query, role, limit }: { tender_id: string; query: string; role?: string; limit?: number }) => {
    const { data: files } = await db.from("tender_files").select("id, role, file_name").eq("tender_id", tender_id);
    const useFiles = (files ?? []).filter((f) => !role || f.role === role);
    if (!useFiles.length) return fail("No files stored for this tender (or role). Use save_pages first.");
    const { data, error } = await db.from("document_pages").select("file_id, page_number, content")
      .in("file_id", useFiles.map((f) => f.id))
      .textSearch("content", query, { type: "websearch", config: "simple" })
      .limit(limit ?? 8);
    if (error) return fail(error.message);
    const byId = new Map(useFiles.map((f) => [f.id, f]));
    return text((data ?? []).map((r) => {
      const idx = Math.max(0, r.content.toLowerCase().indexOf(query.toLowerCase().split(/\s+/)[0]));
      return {
        file: byId.get(r.file_id)?.file_name, role: byId.get(r.file_id)?.role,
        page: r.page_number, snippet: r.content.slice(Math.max(0, idx - 200), idx + 500),
      };
    }));
  },
});

mcp.tool("get_page", {
  description: "Full text of one page (physical PDF page number) of a stored document.",
  inputSchema: z.object({
    tender_id: z.string(), role: z.enum(["tender", "corrigendum", "bidder", "other"]), page_number: z.number().int().positive(),
  }),
  handler: async ({ tender_id, role, page_number }: { tender_id: string; role: string; page_number: number }) => {
    const f = await latestFile(tender_id, role);
    if (!f) return fail("No such file stored");
    const { data } = await db.from("document_pages").select("content").eq("file_id", f.id).eq("page_number", page_number).maybeSingle();
    return data ? text({ file: f.file_name, page: page_number, content: data.content }) : fail("Page not stored");
  },
});

// ---- master data -------------------------------------------------------------
mcp.tool("set_company_profile", {
  description: "Create or update OUR company profile (one row).",
  inputSchema: z.object({
    legal_name: z.string(), pan: z.string().optional(), gst: z.string().optional(), cin: z.string().optional(),
    address: z.string().optional(), authorised_signatory: z.string().optional(),
    signatory_designation: z.string().optional(), email: z.string().optional(), phone: z.string().optional(),
  }),
  handler: async (args: Json) => {
    const { error } = await db.from("company_profile").upsert({ id: 1, ...args });
    if (error) return fail(error.message);
    await logActivity("set_company_profile", null, args.legal_name);
    return text("Company profile saved.");
  },
});

mcp.tool("add_bank_account", {
  description: "Add one of OUR bank accounts (used for EMD payment).",
  inputSchema: z.object({
    label: z.string(), account_holder: z.string(), bank_name: z.string(), branch: z.string().optional(),
    account_no: z.string(), ifsc: z.string(), account_type: z.string().optional(), is_default: z.boolean().optional(),
  }),
  handler: async (args: Json) => {
    const { data, error } = await db.from("bank_accounts").upsert(args, { onConflict: "account_no" }).select("id").single();
    if (error) return fail(error.message);
    await logActivity("add_bank_account", null, args.label);
    return text({ saved: true, id: data.id });
  },
});

mcp.tool("add_company_document", {
  description:
    "Register one proof document of OURS (turnover certificate, experience certificate, balance sheet ...). " +
    "Put the figures in amount_inr / quantity / financial_year so eligibility can match them.",
  inputSchema: z.object({
    doc_type: z.enum(["pan", "gst", "incorporation", "turnover_certificate", "audited_balance_sheet", "net_worth_certificate",
      "experience_certificate", "work_order", "bis_certificate", "test_report", "maf", "iso", "msme",
      "power_of_attorney", "board_resolution", "bank_solvency", "other"]),
    title: z.string(),
    financial_year: z.string().optional(), amount_inr: z.number().optional(),
    quantity: z.number().optional(), quantity_unit: z.string().optional(),
    client_name: z.string().optional(), issued_by: z.string().optional(),
    issue_date: z.string().optional(), valid_till: z.string().optional(),
    scope_note: z.string().optional().describe("e.g. 'supply only' vs 'supply + installation'"),
    storage_path: z.string().optional(),
  }),
  handler: async (args: Json) => {
    const { data, error } = await db.from("company_documents").insert(args).select("id").single();
    if (error) return fail(error.message);
    await logActivity("add_company_document", null, `${args.doc_type}: ${args.title}`);
    return text({ saved: true, id: data.id });
  },
});

// ---- tender + files ---------------------------------------------------------
mcp.tool("create_tender", {
  description: "Create (or update the header of) a tender. id = the tender / bid number exactly as printed.",
  inputSchema: z.object({
    id: z.string(), title: z.string(),
    authority: z.string().optional(), department: z.string().optional(), state: z.string().optional(),
    tender_type: z.string().optional(), estimated_value_inr: z.number().optional(),
    bid_due_at: z.string().optional().describe("ISO date-time, India time e.g. 2026-12-15T15:00:00+05:30"),
    pre_bid_at: z.string().optional(), bid_validity_days: z.number().int().optional(),
    owner: z.string().optional(), remarks: z.string().optional(),
    packages: z.array(z.object({
      code: z.string(), region: z.string().optional(), description: z.string().optional(),
      capacity: z.string().optional(), emd_inr: z.number().optional(), selected: z.boolean().optional(),
    })).optional(),
  }),
  handler: async ({ packages, ...t }: Json) => {
    const { error } = await db.from("tenders").upsert(t, { onConflict: "id" });
    if (error) return fail(error.message);
    if (packages?.length) {
      const { error: e2 } = await db.from("tender_packages")
        .upsert(packages.map((p: Json) => ({ ...p, tender_id: t.id })), { onConflict: "tender_id,code" });
      if (e2) return fail(e2.message);
    }
    await logActivity("create_tender", t.id, t.title);
    return text(`Tender ${t.id} saved with ${packages?.length ?? 0} package(s).`);
  },
});

mcp.tool("save_pages", {
  description:
    "Store the page-by-page text of a document so quotes can be verified and searched. " +
    "Send at most ~25 pages per call (call repeatedly). page_number = PHYSICAL pdf page (first page = 1). " +
    "Copy the text faithfully, do not summarise.",
  inputSchema: z.object({
    tender_id: z.string(),
    role: z.enum(["tender", "corrigendum", "bidder", "other"]),
    file_name: z.string(),
    page_count: z.number().int().positive().optional().describe("total pages of the whole file"),
    pages: z.array(z.object({ page_number: z.number().int().positive(), content: z.string() })).min(1).max(40),
  }),
  handler: async ({ tender_id, role, file_name, page_count, pages }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found. Use create_tender first.`);
    let { data: f } = await db.from("tender_files").select("id").eq("tender_id", tender_id)
      .eq("role", role).eq("file_name", file_name).limit(1).maybeSingle();
    if (!f) {
      const ins = await db.from("tender_files")
        .insert({ tender_id, role, file_name, page_count, status: "processing" }).select("id").single();
      if (ins.error) return fail(ins.error.message);
      f = ins.data;
    }
    const rows = pages.map((p: Json) => ({
      file_id: f!.id, tender_id, page_number: p.page_number, content: p.content, extraction_method: "claude",
    }));
    const { error } = await db.from("document_pages").upsert(rows, { onConflict: "file_id,page_number" });
    if (error) return fail(error.message);
    const { count } = await db.from("document_pages").select("id", { count: "exact", head: true }).eq("file_id", f!.id);
    const total = page_count ?? null;
    await db.from("tender_files").update({
      pages_loaded: count ?? 0,
      ...(total ? { page_count: total } : {}),
      status: total && (count ?? 0) >= total ? "ready" : "partial",
    }).eq("id", f!.id);
    await logActivity("save_pages", tender_id, `${file_name}: +${pages.length} pages (${count} stored)`);
    return text({ stored_pages_total: count, of: total, status: total && (count ?? 0) >= total ? "ready" : "partial" });
  },
});

// ---- requirements -----------------------------------------------------------
mcp.tool("save_requirements", {
  description:
    "Save requirements read from the tender or a corrigendum. Quotes are verified against stored pages " +
    "(call save_pages first). To record a corrigendum amendment pass supersedes_id of the original requirement: " +
    "the original is kept (is_effective=false) and the new row becomes the effective one. " +
    "replace_existing=true first removes this tender's earlier TENDER-sourced requirements of the same kinds (re-run).",
  inputSchema: z.object({
    tender_id: z.string(),
    items: z.array(RequirementItem).min(1).max(60),
    replace_existing: z.boolean().optional(),
  }),
  handler: async ({ tender_id, items, replace_existing }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const tenderFile = await latestFile(tender_id, "tender");
    const corrFile = await latestFile(tender_id, "corrigendum");
    if (replace_existing) {
      const kinds = [...new Set(items.map((i: Json) => i.kind))];
      await db.from("tender_requirements").delete()
        .eq("tender_id", tender_id).eq("source", "tender").in("kind", kinds);
    }
    const saved: Json[] = [];
    const warnings: string[] = [];
    for (const it of items as Json[]) {
      const source = it.source ?? "tender";
      const file = source === "corrigendum" ? corrFile : tenderFile;
      const v = await verifyQuote(file?.id ?? null, it.page_number, it.quote);
      if (it.quote && !v.verified) {
        warnings.push(`NOT VERIFIED: "${it.label}" - quote not found in the stored ${source} pages` +
          `${file ? "" : " (no " + source + " pages stored yet)"}. Fix page/quote or call save_pages.`);
      }
      let corrigendum_id: string | null = null;
      if (source === "corrigendum" && it.corrigendum_number) {
        const { data: c } = await db.from("corrigenda").select("id")
          .eq("tender_id", tender_id).eq("number", it.corrigendum_number).maybeSingle();
        corrigendum_id = c?.id ?? null;
        if (!corrigendum_id) warnings.push(`Corrigendum '${it.corrigendum_number}' not found; call save_corrigendum first.`);
      }
      const { corrigendum_number: _cn, ...rest } = it;
      const { data, error } = await db.from("tender_requirements").insert({
        ...rest, tender_id, source,
        file_id: file?.id ?? null, corrigendum_id,
        page_number: v.page ?? it.page_number ?? null,
        quote_verified: v.verified,
        level: it.level ?? "required",
        created_by: "claude",
      }).select("id, kind, label, quote_verified").single();
      if (error) { warnings.push(`FAILED "${it.label}": ${error.message}`); continue; }
      if (it.supersedes_id) {
        await db.from("tender_requirements").update({ is_effective: false }).eq("id", it.supersedes_id);
      }
      saved.push(data);
    }
    await logActivity("save_requirements", tender_id, `${saved.length} saved, ${warnings.length} warnings`);
    return text({ saved, warnings });
  },
});

mcp.tool("save_corrigendum", {
  description:
    "Record a corrigendum and the list of changes it makes. After this, save the amended requirements with " +
    "save_requirements (source='corrigendum', supersedes_id=original).",
  inputSchema: z.object({
    tender_id: z.string(),
    number: z.string().describe("e.g. 'Corrigendum-1'"),
    issue_date: z.string().optional(),
    overview: z.string().optional(),
    changes: z.array(z.object({
      topic: z.string(), old_value: z.string().optional(), new_value: z.string().optional(),
      description: z.string().optional(), page_number: z.number().int().optional(),
      clause_ref: z.string().optional(), is_critical: z.boolean().optional(),
    })).optional(),
  }),
  handler: async ({ tender_id, number, issue_date, overview, changes }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const file = await latestFile(tender_id, "corrigendum");
    const { data, error } = await db.from("corrigenda").upsert(
      { tender_id, number, issue_date, overview, file_id: file?.id ?? null }, { onConflict: "tender_id,number" },
    ).select("id").single();
    if (error) return fail(error.message);
    await db.from("corrigendum_changes").delete().eq("corrigendum_id", data.id);
    if (changes?.length) {
      const { error: e2 } = await db.from("corrigendum_changes")
        .insert(changes.map((c: Json) => ({ ...c, corrigendum_id: data.id, tender_id })));
      if (e2) return fail(e2.message);
    }
    await logActivity("save_corrigendum", tender_id, `${number}: ${changes?.length ?? 0} changes`);
    return text({ corrigendum_id: data.id, changes: changes?.length ?? 0 });
  },
});

// ---- stage 1 ----------------------------------------------------------------
mcp.tool("save_eligibility", {
  description:
    "Save the eligibility verdict per requirement (get requirement ids from get_tender_overview). " +
    "A 'Pass' MUST have company_document_id or evidence_quote - the database rejects it otherwise. " +
    "Never mark Pass when our proof is missing: use 'Under Review'.",
  inputSchema: z.object({
    tender_id: z.string(),
    results: z.array(z.object({
      requirement_id: z.string(),
      status: z.enum(["Pass", "Fail", "Under Review", "Pending"]),
      reasoning: z.string(),
      company_document_id: z.string().optional(),
      our_value: z.string().optional(),
      evidence_quote: z.string().optional(),
    })).min(1),
  }),
  handler: async ({ tender_id, results }: Json) => {
    const saved: Json[] = [];
    const errors: Json[] = [];
    for (const r of results as Json[]) {
      const { error } = await db.from("eligibility_results").upsert(
        { ...r, tender_id, checked_by: "claude", checked_at: new Date().toISOString() },
        { onConflict: "requirement_id" },
      );
      if (error) errors.push({ requirement_id: r.requirement_id, error: error.message });
      else saved.push(r.requirement_id);
    }
    await logActivity("save_eligibility", tender_id, `${saved.length} saved, ${errors.length} errors`);
    const { data: summary } = await db.from("v_eligibility_summary").select("*").eq("tender_id", tender_id);
    return text({ saved: saved.length, errors, summary });
  },
});

mcp.tool("save_required_documents", {
  description:
    "Save the tender's document checklist (Other Documents required, stage 4 / 5). One row per checklist line, " +
    "re-sending a name updates it. status Ready only if we really hold the document.",
  inputSchema: z.object({
    tender_id: z.string(),
    items: z.array(z.object({
      name: z.string(), seq: z.number().int().optional(), level: Level.optional(),
      condition_text: z.string().optional(), clause_ref: z.string().optional(),
      page_number: z.number().int().optional(), quote: z.string().optional(),
      status: z.enum(["Ready", "Missing", "Not Applicable", "Under Review"]).optional(),
      company_document_id: z.string().optional(), note: z.string().optional(),
    })).min(1).max(80),
  }),
  handler: async ({ tender_id, items }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const file = await latestFile(tender_id, "tender");
    const warnings: string[] = [];
    const rows = [];
    for (const it of items as Json[]) {
      const v = await verifyQuote(file?.id ?? null, it.page_number, it.quote);
      if (it.quote && !v.verified) warnings.push(`NOT VERIFIED: "${it.name}"`);
      rows.push({ ...it, tender_id, page_number: v.page ?? it.page_number ?? null, quote_verified: v.verified });
    }
    const { error } = await db.from("required_documents").upsert(rows, { onConflict: "tender_id,name" });
    if (error) return fail(error.message);
    await logActivity("save_required_documents", tender_id, `${rows.length} items`);
    return text({ saved: rows.length, warnings });
  },
});

mcp.tool("update_checklist_status", {
  description:
    "Update the status of lines of the tender's document checklist. Match a line by its seq number or its exact name. " +
    "'Ready' REQUIRES company_document_id (the proof we hold, from get_company_profile) - otherwise it is rejected. " +
    "'Not Applicable' requires a note saying why. Use 'Under Review' when we hold something that may not be acceptable.",
  inputSchema: z.object({
    tender_id: z.string(),
    updates: z.array(z.object({
      seq: z.number().int().optional(),
      name: z.string().optional(),
      status: z.enum(["Ready", "Missing", "Not Applicable", "Under Review"]),
      company_document_id: z.string().optional(),
      note: z.string().optional(),
    })).min(1).max(80),
  }),
  handler: async ({ tender_id, updates }: Json) => {
    const { data: rows } = await db.from("required_documents").select("id, seq, name").eq("tender_id", tender_id);
    if (!rows?.length) return fail(`No checklist saved for '${tender_id}'. Use save_required_documents first.`);
    const results: Json[] = [];
    for (const u of updates as Json[]) {
      const ref = u.seq ?? u.name;
      const row = rows.find((r) => (u.seq != null && r.seq === u.seq) || (u.name && r.name === u.name));
      if (!row) { results.push({ ref, ok: false, error: "no such checklist line (use seq or exact name)" }); continue; }
      if (u.status === "Ready" && !u.company_document_id) {
        results.push({ ref, ok: false, error: "Ready needs company_document_id (the proof we hold)" }); continue;
      }
      if (u.status === "Not Applicable" && !u.note) {
        results.push({ ref, ok: false, error: "Not Applicable needs a note explaining why" }); continue;
      }
      if (u.company_document_id) {
        const { data: d } = await db.from("company_documents").select("id").eq("id", u.company_document_id).maybeSingle();
        if (!d) { results.push({ ref, ok: false, error: "company_document_id not found" }); continue; }
      }
      const patch: Json = { status: u.status };
      if (u.company_document_id) patch.company_document_id = u.company_document_id;
      if (u.note !== undefined) patch.note = u.note;
      const { error } = await db.from("required_documents").update(patch).eq("id", row.id);
      results.push(error ? { ref, ok: false, error: error.message } : { ref, ok: true, name: row.name, status: u.status });
    }
    const ok = results.filter((r) => r.ok).length;
    await logActivity("update_checklist_status", tender_id, `${ok}/${results.length} updated`);
    const { data: all } = await db.from("required_documents").select("status").eq("tender_id", tender_id);
    const counts: Record<string, number> = {};
    for (const r of all ?? []) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return text({ updated: ok, results, checklist_counts: counts });
  },
});

// ---- stage 2 ----------------------------------------------------------------
mcp.tool("save_sample_info", {
  description:
    "Save the sample display event(s), documents to carry and equipment to carry (with specifications). " +
    "Replaces what was saved before for this tender (re-run safe). Quotes are verified.",
  inputSchema: z.object({
    tender_id: z.string(),
    events: z.array(z.object({
      event_type: z.enum(["sample_display", "pre_bid", "site_visit", "other"]).optional(),
      starts_at: z.string().optional().describe("ISO with +05:30"), ends_at: z.string().optional(),
      location: z.string().optional(), instructions: z.string().optional(),
      page_number: z.number().int().optional(), quote: z.string().optional(),
    })).optional(),
    items: z.array(z.object({
      item_type: z.enum(["document", "equipment"]), name: z.string(),
      specification: z.string().optional(), quantity: z.string().optional(),
      is_mandatory: z.boolean().optional(),
      page_number: z.number().int().optional(), quote: z.string().optional(),
    })).optional(),
  }),
  handler: async ({ tender_id, events, items }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const file = await latestFile(tender_id, "tender");
    const warnings: string[] = [];
    const prep = async (arr: Json[], label: (x: Json) => string) => {
      const out = [];
      for (const x of arr) {
        const v = await verifyQuote(file?.id ?? null, x.page_number, x.quote);
        if (x.quote && !v.verified) warnings.push(`NOT VERIFIED: ${label(x)}`);
        out.push({ ...x, tender_id, page_number: v.page ?? x.page_number ?? null, quote_verified: v.verified });
      }
      return out;
    };
    if (events) {
      await db.from("sample_events").delete().eq("tender_id", tender_id);
      const rows = await prep(events, (x) => x.event_type ?? "event");
      if (rows.length) { const { error } = await db.from("sample_events").insert(rows); if (error) return fail(error.message); }
    }
    if (items) {
      await db.from("sample_carry_items").delete().eq("tender_id", tender_id);
      const rows = await prep(items, (x) => x.name);
      if (rows.length) { const { error } = await db.from("sample_carry_items").insert(rows); if (error) return fail(error.message); }
    }
    await logActivity("save_sample_info", tender_id, `${events?.length ?? 0} events, ${items?.length ?? 0} items`);
    return text({ events: events?.length ?? 0, items: items?.length ?? 0, warnings });
  },
});

mcp.tool("save_letter", {
  description:
    "Save a drafted letter (MAF, consent_letter, emd_form, undertaking). Each call creates a new version. " +
    "body = full final text.",
  inputSchema: z.object({
    tender_id: z.string(),
    kind: z.enum(["maf", "consent_letter", "emd_form", "undertaking", "other"]),
    title: z.string(), body: z.string(),
    status: z.enum(["draft", "approved", "signed", "submitted"]).optional(),
  }),
  handler: async ({ tender_id, kind, title, body, status }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const { data: last } = await db.from("generated_letters").select("version")
      .eq("tender_id", tender_id).eq("kind", kind).order("version", { ascending: false }).limit(1);
    const version = (last?.[0]?.version ?? 0) + 1;
    const { error } = await db.from("generated_letters")
      .insert({ tender_id, kind, title, body, version, status: status ?? "draft", created_by: "claude" });
    if (error) return fail(error.message);
    await logActivity("save_letter", tender_id, `${kind} v${version}`);
    return text({ saved: true, kind, version });
  },
});

// ---- stage 3 ----------------------------------------------------------------
mcp.tool("save_emd", {
  description:
    "Save EMD and tender fee. They are SEPARATE: emd_amount_inr is the EMD / earnest money / bid security only; " +
    "the tender fee / document fee goes in fee_amount_inr (fee_applicable=false when the tender has no fee). " +
    "Only fill payment fields (utr_number, payment_date) from what the human tells you.",
  inputSchema: z.object({
    tender_id: z.string(),
    emd_amount_inr: z.number().optional(),
    fee_applicable: z.boolean().optional(), fee_amount_inr: z.number().optional(),
    combined_payment: z.boolean().optional(),
    dept_account_holder: z.string().optional(), dept_bank_name: z.string().optional(),
    dept_branch: z.string().optional(), dept_account_no: z.string().optional(), dept_ifsc: z.string().optional(),
    self_bank_account_id: z.string().optional(),
    utr_number: z.string().optional(), payment_date: z.string().optional(),
    form_spec: z.record(z.string(), z.any()).optional().describe("the tender's own EMD form: title, fields, notes"),
  }),
  handler: async (args: Json) => {
    if (!(await tenderExists(args.tender_id))) return fail(`Tender '${args.tender_id}' not found.`);
    const { error } = await db.from("emd_payments").upsert(args, { onConflict: "tender_id" });
    if (error) return fail(error.message);
    await logActivity("save_emd", args.tender_id, `EMD ${args.emd_amount_inr ?? "-"} fee ${args.fee_amount_inr ?? "-"}`);
    return text("EMD / fee saved.");
  },
});

// ---- stages 4-10 --------------------------------------------------------------
mcp.tool("update_stage", {
  description:
    "Set progress of a stage for a tender. status Done moves the tender to the next stage. " +
    "Only a human confirms 'submit' (portal submission) - never mark it Done on your own.",
  inputSchema: z.object({
    tender_id: z.string(),
    stage_key: z.enum(["tender_details", "eligibility", "sample", "emd", "documents", "portal_upload", "submit",
      "technical_open", "financial_open", "negotiation", "work_order"]),
    status: z.enum(["Pending", "In Progress", "Done", "Blocked", "Not Applicable"]),
    planned_date: z.string().optional(), actual_date: z.string().optional(),
    done_by: z.string().optional(), remarks: z.string().optional(),
    data: z.record(z.string(), z.any()).optional(),
  }),
  handler: async ({ tender_id, stage_key, status, ...rest }: Json) => {
    if (!(await tenderExists(tender_id))) return fail(`Tender '${tender_id}' not found.`);
    const { error } = await db.from("stage_progress").upsert(
      { tender_id, stage_key, status, ...rest }, { onConflict: "tender_id,stage_key" });
    if (error) return fail(error.message);
    let moved: string | null = null;
    if (status === "Done" || status === "Not Applicable") {
      const { data: cur } = await db.from("stage_defs").select("seq").eq("stage_key", stage_key).single();
      const { data: next } = await db.from("stage_defs").select("stage_key").gt("seq", cur!.seq).order("seq").limit(1);
      if (next?.[0]) {
        await db.from("tenders").update({ current_stage: next[0].stage_key }).eq("id", tender_id);
        moved = next[0].stage_key;
      }
    }
    await logActivity("update_stage", tender_id, `${stage_key} -> ${status}`);
    return text({ saved: true, tender_moved_to: moved });
  },
});

mcp.tool("save_bid_results", {
  description: "Technical / financial opening results (stages 7-8): one row per bidder. Replaces earlier rows for the package.",
  inputSchema: z.object({
    tender_id: z.string(), package_code: z.string().optional(),
    bidders: z.array(z.object({
      bidder_name: z.string(), is_us: z.boolean().optional(), technical_status: z.string().optional(),
      disqualification_reason: z.string().optional(), quoted_rate_inr: z.number().optional(), rank: z.number().int().optional(),
    })).min(1),
  }),
  handler: async ({ tender_id, package_code, bidders }: Json) => {
    let del = db.from("bid_results").delete().eq("tender_id", tender_id);
    del = package_code ? del.eq("package_code", package_code) : del.is("package_code", null);
    await del;
    const { error } = await db.from("bid_results")
      .insert(bidders.map((b: Json) => ({ ...b, tender_id, package_code: package_code ?? null })));
    if (error) return fail(error.message);
    await logActivity("save_bid_results", tender_id, `${bidders.length} bidders`);
    return text({ saved: bidders.length });
  },
});

mcp.tool("save_work_order", {
  description: "Work order details and bank guarantee (stage 10).",
  inputSchema: z.object({
    tender_id: z.string(), wo_number: z.string().optional(), wo_date: z.string().optional(),
    contract_value_inr: z.number().optional(), summary: z.string().optional(),
    bg_amount_inr: z.number().optional(), bg_bank: z.string().optional(), bg_number: z.string().optional(),
    bg_valid_till: z.string().optional(), affidavit_requirements: z.string().optional(),
  }),
  handler: async (args: Json) => {
    if (!(await tenderExists(args.tender_id))) return fail(`Tender '${args.tender_id}' not found.`);
    const { error } = await db.from("work_orders").upsert(args, { onConflict: "tender_id" });
    if (error) return fail(error.message);
    await logActivity("save_work_order", args.tender_id, args.wo_number ?? "");
    return text("Work order saved.");
  },
});

mcp.tool("add_note", {
  description: "Append a free-text note to a tender's remarks (and the audit log).",
  inputSchema: z.object({ tender_id: z.string(), note: z.string() }),
  handler: async ({ tender_id, note }: { tender_id: string; note: string }) => {
    const { data } = await db.from("tenders").select("remarks").eq("id", tender_id).maybeSingle();
    if (!data) return fail(`Tender '${tender_id}' not found.`);
    const stamp = new Date().toISOString().slice(0, 10);
    await db.from("tenders").update({ remarks: `${data.remarks ? data.remarks + "\n" : ""}[${stamp}] ${note}` }).eq("id", tender_id);
    await logActivity("add_note", tender_id, note.slice(0, 200));
    return text("Note added.");
  },
});

// ---- history + small updates ------------------------------------------------------
mcp.tool("get_activity_log", {
  description:
    "The audit trail: what was saved or changed, when, by which tool. Use it for 'kya hua / history / kisne kya kiya'. " +
    "Optional tender_id filter; newest first. Times are India time.",
  inputSchema: z.object({
    tender_id: z.string().optional(),
    limit: z.number().int().positive().max(200).optional(),
  }),
  handler: async ({ tender_id, limit }: { tender_id?: string; limit?: number }) => {
    let q = db.from("activity_log").select("at, actor, tool, tender_id, summary")
      .order("at", { ascending: false }).limit(limit ?? 40);
    if (tender_id) q = q.eq("tender_id", tender_id);
    const { data, error } = await q;
    if (error) return fail(error.message);
    return text((data ?? []).map((r: Json) => ({ when: ist(r.at), by: r.actor, action: r.tool, tender: r.tender_id, what: r.summary })));
  },
});

mcp.tool("update_sample_items", {
  description:
    "Mark documents / equipment to carry for the sample display as ready or not ready (match by exact name or item id). " +
    "Use when the user says an item is packed / ready.",
  inputSchema: z.object({
    tender_id: z.string(),
    updates: z.array(z.object({
      id: z.string().optional(), name: z.string().optional(),
      ready: z.boolean(),
    })).min(1).max(60),
  }),
  handler: async ({ tender_id, updates }: Json) => {
    const { data: rows } = await db.from("sample_carry_items").select("id, name").eq("tender_id", tender_id);
    if (!rows?.length) return fail(`No sample items saved for '${tender_id}'. Use save_sample_info first.`);
    const results: Json[] = [];
    for (const u of updates as Json[]) {
      const row = rows.find((r) => (u.id && r.id === u.id) || (u.name && r.name === u.name));
      if (!row) { results.push({ ref: u.id ?? u.name, ok: false, error: "no such item (use exact name or id)" }); continue; }
      const { error } = await db.from("sample_carry_items").update({ ready: u.ready }).eq("id", row.id);
      results.push(error ? { ref: row.name, ok: false, error: error.message } : { ref: row.name, ok: true, ready: u.ready });
    }
    await logActivity("update_sample_items", tender_id, `${results.filter((r) => r.ok).length}/${results.length} updated`);
    return text({ results });
  },
});

// ---- files (Supabase Storage) ---------------------------------------------------
const BUCKET = "tender-files";
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120) || "file";
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const ASSET_COLS: Record<string, string> = {
  letterhead: "letterhead_path", logo: "logo_path", signature: "signature_path", stamp: "stamp_path",
};

mcp.tool("request_file_upload", {
  description:
    "Get a one-time upload link for a real file (certificate PDF, tender PDF, letterhead, logo, signature, stamp). " +
    "Files attached in the chat are NOT visible to the server, so the file must be uploaded through this link: " +
    "give the link to the user ('is link ko kholo aur file chuno'); in Claude Code you may instead run the returned " +
    "curl command with the local file path. The link works once and expires in 2 hours. " +
    "purpose=company_document needs company_document_id (call add_company_document first); " +
    "purpose=tender_file needs tender_id + role (use the same file_name you gave save_pages); " +
    "purpose=letterhead|logo|signature|stamp attach to our company profile.",
  inputSchema: z.object({
    purpose: z.enum(["company_document", "tender_file", "letterhead", "logo", "signature", "stamp"]),
    file_name: z.string().describe("name of the file, e.g. 'turnover_cert_2425.pdf'"),
    company_document_id: z.string().optional(),
    tender_id: z.string().optional(),
    role: z.enum(["tender", "corrigendum", "bidder", "other"]).optional(),
  }),
  handler: async (a: Json) => {
    const attach: Json = {};
    let folder = a.purpose as string;
    if (a.purpose === "company_document") {
      if (!a.company_document_id) return fail("company_document_id is required for purpose=company_document (call add_company_document first).");
      const { data } = await db.from("company_documents").select("id").eq("id", a.company_document_id).maybeSingle();
      if (!data) return fail("company_document_id not found.");
      attach.company_document_id = a.company_document_id;
      folder = `company_documents/${a.company_document_id}`;
    } else if (a.purpose === "tender_file") {
      if (!a.tender_id || !a.role) return fail("tender_id and role are required for purpose=tender_file.");
      if (!(await tenderExists(a.tender_id))) return fail(`Tender '${a.tender_id}' not found.`);
      attach.tender_id = a.tender_id; attach.role = a.role;
      folder = `tenders/${safeName(a.tender_id)}/${a.role}`;
    } else {
      folder = `company/${a.purpose}`;
    }
    const path = `${folder}/${crypto.randomUUID().slice(0, 8)}-${safeName(a.file_name)}`;
    const { data: req, error } = await db.from("upload_requests")
      .insert({ purpose: a.purpose, file_name: a.file_name, storage_path: path, attach_to: attach })
      .select("id").single();
    if (error) return fail(error.message);
    const base = `${Deno.env.get("SUPABASE_URL")}/functions/v1/${FUNCTION_NAME}/${Deno.env.get("MCP_SECRET")}/upload/${req.id}`;
    return text({
      upload_link: base,
      instructions_for_user: "Is link ko browser me kholo, file chuno aur 'Upload' dabao. Link ek baar hi chalega (2 ghante).",
      claude_code_curl: `curl -F "file=@<local file path>" "${base}"`,
      after_upload: "The file is attached automatically. Tell the user once they confirm; verify with get_file_link.",
    });
  },
});

mcp.tool("get_file_link", {
  description:
    "Get a temporary (1 hour) download link for a stored file, so the user can open / download / send it. " +
    "Give exactly one of: company_document_id, (tender_id + role), letter_id (generated letter file), or asset " +
    "(letterhead | logo | signature | stamp).",
  inputSchema: z.object({
    company_document_id: z.string().optional(),
    tender_id: z.string().optional(), role: z.enum(["tender", "corrigendum", "bidder", "other"]).optional(),
    letter_id: z.string().optional(),
    asset: z.enum(["letterhead", "logo", "signature", "stamp"]).optional(),
  }),
  handler: async (a: Json) => {
    let path: string | null = null, label = "file";
    if (a.company_document_id) {
      const { data } = await db.from("company_documents").select("storage_path, title").eq("id", a.company_document_id).maybeSingle();
      path = data?.storage_path ?? null; label = data?.title ?? label;
    } else if (a.tender_id && a.role) {
      const { data } = await db.from("tender_files").select("storage_path, file_name").eq("tender_id", a.tender_id).eq("role", a.role)
        .not("storage_path", "is", null).order("created_at", { ascending: false }).limit(1);
      path = data?.[0]?.storage_path ?? null; label = data?.[0]?.file_name ?? label;
    } else if (a.letter_id) {
      const { data } = await db.from("generated_letters").select("storage_path, title").eq("id", a.letter_id).maybeSingle();
      path = data?.storage_path ?? null; label = data?.title ?? label;
    } else if (a.asset) {
      const col = ASSET_COLS[a.asset];
      const { data } = await db.from("company_profile").select(col).eq("id", 1).maybeSingle();
      path = (data as Json)?.[col] ?? null; label = a.asset;
    } else return fail("Give company_document_id, or tender_id+role, or letter_id, or asset.");
    if (!path) return fail(`No file uploaded yet for this ${label}. Use request_file_upload to get an upload link.`);
    const { data, error } = await db.storage.from(BUCKET).createSignedUrl(path, 3600);
    if (error) return fail(error.message);
    return text({ name: label, download_link: data.signedUrl, valid_for: "1 hour" });
  },
});

// ----------------------------------------------------------------------------
// HTTP: /tender-mcp/<secret>/mcp
// ----------------------------------------------------------------------------
const transport = new StreamableHttpTransport();
const httpHandler = transport.bind(mcp);

const mcpApp = new Hono();

function secretOk(given: string) {
  const expected = Deno.env.get("MCP_SECRET") ?? "";
  if (expected.length < 24) return false; // refuse to run with a weak / missing secret
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// Standing instructions sent to the client in the MCP `initialize` reply, so the
// user never has to mention playbooks, tools or stages - they just talk.
const SERVER_INSTRUCTIONS = `You are the tender assistant for RBP Energy (India) Pvt Ltd, working through the tender-fms tools. The user is a business person, not a developer: they will talk in their own words (Hindi, Hinglish, English, short or vague) and will never mention playbooks, tools, stages or databases. Work out what they want and do it.

LANGUAGE: reply in the language and tone the user writes in (Hinglish -> Hinglish). Keep it plain and short. Never show tool names, JSON, ids or the word "playbook"; show tender numbers, dates (IST), rupee amounts, page numbers.

HOW TO START: at the start of any tender conversation call get_dashboard (and get_company_profile if company data matters) so you know what already exists. Before doing the work of a stage, silently call get_playbook for that stage and follow it; before writing about an existing tender call get_tender_overview. Never ask the user to do this.

INTENT -> ACTION (examples, not exhaustive):
- A tender PDF (and/or corrigendum) is attached, or "naya tender aaya hai / ye tender dekho" -> create the tender, read the PDF yourself, save pages/requirements/corrigendum/checklist/sample/EMD data, then give a short summary and say what you need next.
- "kya pending hai / status / dashboard / kaun si tender kab tak" -> get_dashboard / get_deadlines.
- "eligibility check karo / hum eligible hain?" -> use stored company data and documents; never mark Pass without proof, otherwise Under Review.
- "company ki details badlo / PAN / GST / certificate add karo" -> set_company_profile / add_company_document / add_bank_account (and update the checklist status if a document now satisfies a tender item).
- "sample / EMD / documents / MAF / consent letter / checklist" -> the matching stage tools.
- "poori report / final package / sab kuch dikhao" -> get_final_package, then present it clearly with the action items.
- "kya badla corrigendum me / original vs amended" -> get_requirement_history.
- Results, work order, notes -> save_bid_results, save_work_order, add_note.

ASK WHEN UNSURE: if the user's request could mean different tenders, packages or actions, if a needed fact is missing (which tender? which package? is the fee applicable? which company document?), or if two sources disagree, ask ONE short clarifying question (offer the likely options) instead of guessing. If a tender PDF is attached without saying what to do, assume "process this tender" and say so. If only one tender exists, assume it.
CONFIRM BEFORE: overwriting or replacing data that already exists, marking something Ready/Not Applicable, or anything that is hard to undo. Reading and adding are fine without asking.

FORMAT (every reply): one bold summary line first; short ## sections; a TABLE for any list of more than 3 items; fixed status words (Pass / Fail / Under Review; Ready / Missing / Not Applicable) in bold; dates like "16 Dec 2026, 05:00 pm IST"; money like "Rs 2,50,00,000 (Rs 2.5 Cr)"; page numbers like (p.32); then "Open items" (HIGH / MEDIUM / LOW) and ONE clear "Next step". No walls of text.
RECORD EVERYTHING: the database is the only memory and the only screen. Save every fact, decision, answer or file the user gives in the same turn (use add_note when there is no field, e.g. a decision or a phone-call result). End each reply that changed data with a short "Recorded:" list. For "kya hua / history" read get_activity_log / get_tender_overview, never answer from memory.

FILES: a file attached in the chat cannot be read by the server. To store a real file (certificate, tender PDF, letterhead, logo, signature, stamp) call request_file_upload and give the user the link ("is link ko kholo aur file chuno"); in Claude Code you may run the returned curl command with the local path. To give the user a file back (or send it onward) call get_file_link. Always register the document first (add_company_document) and then attach the file.

NEVER invent facts: use only what the tender documents and stored company records say; quote page numbers; if the PDF is unreadable, say so. Humans do portal upload, payment/UTR and signing - tell the user exactly what they must do and record it when they report back.

AFTER EACH ACTION tell the user in 2-5 lines what you did, what is still open, and the single next thing you need from them.`;

async function withInstructions(res: Response, wasInit: boolean): Promise<Response> {
  if (!wasInit) return res;
  try {
    const body = await res.text();
    const patch = (s: string) => {
      const j = JSON.parse(s);
      if (j?.result && typeof j.result === "object") j.result.instructions = SERVER_INSTRUCTIONS;
      return JSON.stringify(j);
    };
    let out: string;
    if (body.trimStart().startsWith("{")) out = patch(body);
    else out = body.split("\n").map((l) => (l.startsWith("data:") ? "data: " + patch(l.slice(5).trim()) : l)).join("\n");
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(out, { status: res.status, headers });
  } catch {
    return res;
  }
}

mcpApp.all("/:secret/mcp", async (c) => {
  if (!secretOk(c.req.param("secret"))) return c.json({ error: "not found" }, 404);
  let wasInit = false;
  if (c.req.method === "POST") {
    try {
      const j = await c.req.raw.clone().json();
      wasInit = !Array.isArray(j) && j?.method === "initialize";
    } catch { /* not json */ }
  }
  return await withInstructions(await httpHandler(c.req.raw), wasInit);
});
// ---- upload page + receiver (single-use link made by request_file_upload) ----------
async function loadUpload(id: string) {
  const { data } = await db.from("upload_requests").select("*").eq("id", id).maybeSingle();
  if (!data) return { err: "Link not found." } as const;
  if (data.used_at) return { err: "This link was already used." } as const;
  if (new Date(data.expires_at).getTime() < Date.now()) return { err: "This link has expired. Ask Claude for a new one." } as const;
  return { req: data as Json } as const;
}
const page = (body: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>RBP Tender - upload</title><body style="font-family:system-ui;max-width:480px;margin:10vh auto;padding:0 16px">${body}</body>`,
  { status, headers: { "content-type": "text/html; charset=utf-8" } });

mcpApp.get("/:secret/upload/:id", async (c) => {
  if (!secretOk(c.req.param("secret"))) return c.json({ error: "not found" }, 404);
  const r = await loadUpload(c.req.param("id"));
  if ("err" in r) return page(`<h3>${esc(r.err!)}</h3>`, 400);
  return page(
    `<h3>Upload: ${esc(r.req.file_name)}</h3><p>For: ${esc(r.req.purpose.replace("_", " "))}</p>` +
    `<form method="post" enctype="multipart/form-data"><input type="file" name="file" required><br><br>` +
    `<button type="submit" style="padding:8px 20px">Upload</button></form>`);
});

mcpApp.post("/:secret/upload/:id", async (c) => {
  if (!secretOk(c.req.param("secret"))) return c.json({ error: "not found" }, 404);
  const wantsHtml = (c.req.header("accept") ?? "").includes("text/html");
  const bad = (m: string, s = 400) => wantsHtml ? page(`<h3>${esc(m)}</h3>`, s) : c.json({ error: m }, s as 400);
  const r = await loadUpload(c.req.param("id"));
  if ("err" in r) return bad(r.err!);
  const req = r.req;
  let file: File | null = null;
  try {
    const form = await c.req.formData();
    const f = form.get("file");
    if (f instanceof File) file = f;
  } catch { /* fallthrough */ }
  if (!file || file.size === 0) return bad("No file received.");
  if (file.size > 50 * 1024 * 1024) return bad("File is larger than 50 MB.");
  const up = await db.storage.from(BUCKET).upload(req.storage_path, file, {
    contentType: file.type || "application/octet-stream", upsert: true,
  });
  if (up.error) return bad(`Upload failed: ${up.error.message}`, 500);

  const a = req.attach_to as Json;
  let attached = "stored";
  if (req.purpose === "company_document" && a.company_document_id) {
    await db.from("company_documents").update({ storage_path: req.storage_path }).eq("id", a.company_document_id);
    attached = "attached to the company document";
  } else if (req.purpose === "tender_file" && a.tender_id) {
    const { data: ex } = await db.from("tender_files").select("id").eq("tender_id", a.tender_id)
      .eq("role", a.role).eq("file_name", req.file_name).limit(1).maybeSingle();
    if (ex) await db.from("tender_files").update({ storage_path: req.storage_path }).eq("id", ex.id);
    else await db.from("tender_files").insert({
      tender_id: a.tender_id, role: a.role, file_name: req.file_name, storage_path: req.storage_path, status: "processing",
    });
    attached = "attached to the tender";
  } else if (ASSET_COLS[req.purpose]) {
    await db.from("company_profile").update({ [ASSET_COLS[req.purpose]]: req.storage_path }).eq("id", 1);
    attached = `saved as company ${req.purpose}`;
  }
  await db.from("upload_requests").update({ used_at: new Date().toISOString() }).eq("id", req.id);
  await logActivity("file_upload", a.tender_id ?? null, `${req.purpose}: ${req.file_name} (${file.size} bytes)`);
  return wantsHtml
    ? page(`<h3>Upload ho gaya &#10003;</h3><p>${esc(req.file_name)} - ${esc(attached)}.<br>Ab Claude ko bol do: "upload ho gaya".</p>`)
    : c.json({ ok: true, file: req.file_name, attached, bytes: file.size });
});

mcpApp.get("/health", (c) => c.json({ ok: true }));

const app = new Hono();
app.route(`/${FUNCTION_NAME}`, mcpApp);

Deno.serve(app.fetch);
