#!/usr/bin/env node
// CheapInboxes + Porkbun MCP server — internal tool for the cold-email domain pipeline.
// Buy domains on Porkbun → import into CheapInboxes → provision mailboxes → sync to sending platforms.
// Spec: docs/superpowers/specs/2026-08-10-cheapinboxes-mcp-design.md

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import path from "node:path";

// ---------- credentials ----------
// process.env always wins. Otherwise keys come from the first .env file found:
// $CHEAPINBOXES_MCP_ENV → .env next to server.mjs → ../.secrets/.env (internal layout).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_CANDIDATES = [
  process.env.CHEAPINBOXES_MCP_ENV,
  path.join(__dirname, ".env"),
  path.resolve(__dirname, "..", ".secrets", ".env"),
].filter(Boolean);
let ENV_PATH = ENV_CANDIDATES[1];

function loadEnvFile() {
  for (const candidate of ENV_CANDIDATES) {
    let text;
    try {
      text = readFileSync(candidate, "utf8");
    } catch {
      continue; // try next candidate — env vars alone are also fine
    }
    ENV_PATH = candidate;
    const out = {};
    for (const line of text.split("\n")) {
      if (line.trim().startsWith("#")) continue;
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
    return out;
  }
  return {};
}
// Re-read on every lookup so key edits in .env apply without restarting the server.
const env = (key, fallback) => process.env[key] ?? loadEnvFile()[key] ?? fallback;

function requireKey(name, hint) {
  const v = env(name);
  if (!v) throw new Error(`Missing ${name} — export it as an env var or add it to ${ENV_PATH} (${hint}).`);
  return v;
}

const CI_BASE = env("CHEAPINBOXES_BASE_URL", "https://api.cheapinboxes.com");
const PB_BASE = env("PORKBUN_BASE_URL", "https://api.porkbun.com/api/json/v3");

// ---------- HTTP helpers ----------
async function ciFetch(method, apiPath, { query, body, headers } = {}) {
  const key = requireKey("CHEAPINBOXES_API_KEY", "CheapInboxes dashboard → Integrations → API");
  const url = new URL(CI_BASE + apiPath);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const detail = typeof data === "string" ? data.slice(0, 1000) : JSON.stringify(data);
    throw new Error(`CheapInboxes ${res.status} on ${method} ${apiPath}: ${detail}`);
  }
  return data;
}

async function pbFetch(apiPath, body = {}, { idempotencyKey } = {}) {
  const apikey = requireKey("PORKBUN_API_KEY", "porkbun.com → Account → API Access");
  const secretapikey = requireKey("PORKBUN_SECRET_KEY", "porkbun.com → Account → API Access");
  const res = await fetch(PB_BASE + apiPath, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ apikey, secretapikey, ...body }),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (typeof data !== "object" || data === null) {
    throw new Error(`Porkbun ${res.status} on ${apiPath}: ${String(text).slice(0, 500)}`);
  }
  if (data.status === "ERROR") {
    // Relay limits/ttlRemaining so rate-limit waits are self-evident.
    throw new Error(`Porkbun ${apiPath}: ${JSON.stringify(data)}`);
  }
  return data;
}

// ---------- server + tool wrapper ----------
const server = new McpServer({ name: "cheapinboxes", version: "1.1.0" });

const asResult = (data) => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});

function tool(name, description, shape, handler) {
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try {
      return asResult(await handler(args ?? {}));
    } catch (e) {
      return { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true };
    }
  });
}

// ---------- runbook ----------
const RUNBOOK = `# End-to-end runbook: Porkbun domain → CheapInboxes mailboxes → sending platform

1. porkbun_check_domain per candidate — availability + live price. Rate limit: 1 check per 10s, space them out.
2. porkbun_register_domain with dry_run:true (default) — verify wouldSucceed + sufficientFunds. Then repeat with
   dry_run:false and cost_cents exactly matching the checked price. This CHARGES the Porkbun account.
   HITL: the live run also requires human_approved:true — show the human the price and get explicit approval first.
3. ci_stage_imports with the purchased domains (source_provider "porkbun") — returns staged_import_id per domain.
4. ci_quote with a cart of {domain, tld, staged_import_id, mailboxes:{provider, count}} — domain lines are $0 for
   imports; sanity-check total_today_cents and monthly. The org promo code (CHEAPINBOXES_PROMO_CODE env) is
   auto-applied to quotes and checkouts — verify promo_code shows as applied in the quote.
5. ci_checkout with the same domains plus mailbox personas ({first_name, last_name, email_prefix} per account),
   optionally integration_id to auto-connect to Instantly/Smartlead. This CHARGES the CheapInboxes card.
   HITL: checkout requires human_approved:true — without it the call returns the itemized quote instead of
   charging. ALWAYS present that quote to the human and get explicit approval before re-calling with
   human_approved:true. The same gate applies to ci_create_mailboxes.
6. Poll ci_list_domains with order_id until each imported domain has nameservers (or ci_domain_nameservers per
   domain to assign/fetch them explicitly).
7. porkbun_set_nameservers on each domain with the CheapInboxes nameservers. Propagation triggers provisioning.
8. Poll ci_get_domain until status "active" (include_runs:true shows provisioning-step history for debugging).
9. ci_list_mailboxes / ci_mailbox_credentials for logins (password, app password, IMAP/SMTP), or
   ci_sync_integration to push all mailboxes to the sending platform.

## Azure Inboxes (Microsoft-powered, flat price per domain)

Up to 20 inboxes per domain, domain included, one flat monthly price per domain (ci_mailbox_pricing →
azureDomainPriceCents). There is no Azure quote endpoint and the order charges in the same call.
A. New domain: a regular extension costing at most $12/yr (ci_tld_pricing). Already-owned domain: ci_stage_imports
   first, then pass isExisting:true — its live inboxes count toward the 20.
B. ci_order_azure without human_approved — returns a local preview (per-domain inbox count, ownership, flat price
   × domains, promo status, card). Present it and get explicit approval.
C. ci_order_azure with the same domains + human_approved:true. Keep the returned idempotency_key: a timeout or 5xx
   is retried with that key and the SAME body, never a new key.
D. Poll ci_list_domains with order_id (imported domains on the nameserver path need their nameservers changed),
   then ci_list_mailboxes. integration_id on the order connects the inboxes to a sending platform on completion.
The regular CHEAPINBOXES_PROMO_CODE does not apply to Azure; CHEAPINBOXES_AZURE_PROMO_CODE is auto-applied if set.

Anything not covered by a curated tool: ci_api (raw CheapInboxes REST) or porkbun_api (raw Porkbun POST).
ci_api refuses the order-placing endpoints — those go through the gated tools above.
Billing sanity: ci_billing_summary. Mailbox unit pricing / volume tiers: ci_mailbox_pricing.`;

tool(
  "runbook",
  "Return the canonical end-to-end flow for buying a domain on Porkbun, importing it into CheapInboxes, provisioning mailboxes, and syncing to a sending platform. Read this first when orchestrating the full pipeline.",
  {},
  async () => RUNBOOK
);

// ---------- Porkbun tools ----------
tool(
  "porkbun_ping",
  "Verify Porkbun API credentials. Returns your public IP and credentialsValid.",
  {},
  async () => pbFetch("/ping")
);

tool(
  "porkbun_pricing",
  "Porkbun registration/renewal/transfer price sheet, optionally filtered to specific TLDs (no leading dots).",
  { tlds: z.array(z.string()).optional().describe('e.g. ["com","net","info"]') },
  async ({ tlds }) => pbFetch("/pricing/get", tlds?.length ? { tlds } : {})
);

tool(
  "porkbun_check_domain",
  "Check availability + live price of one domain on Porkbun. RATE LIMIT: 1 check per 10 seconds — space out batches. The returned price (USD) is what porkbun_register_domain's cost_cents must match.",
  { domain: z.string().describe('Full domain, e.g. "acmeoutreach.com"') },
  async ({ domain }) => pbFetch(`/domain/checkDomain/${domain}`)
);

tool(
  "porkbun_register_domain",
  "BILLABLE — register (buy) a domain on Porkbun. dry_run defaults to TRUE (validates + previews cost without charging); pass dry_run:false to actually purchase. HITL GATE: a live run (dry_run:false) additionally requires human_approved:true — without it the call charges NOTHING and returns instructions. Present the checked price to the human and only re-call with human_approved:true after they explicitly approve. NEVER set human_approved:true on your own initiative. cost_cents must exactly match the current price from porkbun_check_domain (Porkbun's double-charge guard). Live runs send agreeToTerms and an auto-generated Idempotency-Key so retries can't double-charge. WHOIS privacy is on by default. Rate limits: 1 attempt/10s, 50 registrations/day.",
  {
    domain: z.string().describe('Full domain to register, e.g. "acmeoutreach.com"'),
    cost_cents: z.number().int().describe("Registration cost in US cents, exactly matching the checked price (e.g. 999 for $9.99)"),
    dry_run: z.boolean().default(true).describe("true (default) = preview only, no charge; false = real purchase"),
    whois_privacy: z.boolean().optional().describe("Override WHOIS privacy (default on)"),
    human_approved: z
      .boolean()
      .default(false)
      .describe("Required for live runs: set true ONLY after the human has seen the price and explicitly approved the purchase in this conversation"),
  },
  async ({ domain, cost_cents, dry_run, whois_privacy, human_approved }) => {
    if (!dry_run && !human_approved) {
      return {
        BLOCKED: "NOT CHARGED — human approval required before a live domain purchase",
        domain,
        cost_cents,
        instructions:
          "Run with dry_run:true first, show the human the domain + price, and only after they explicitly approve re-call with dry_run:false and human_approved:true.",
      };
    }
    const body = { cost: cost_cents, agreeToTerms: "yes" };
    if (dry_run) body.dryRun = true;
    if (whois_privacy !== undefined) body.whoisPrivacy = whois_privacy;
    return pbFetch(`/domain/create/${domain}`, body, dry_run ? {} : { idempotencyKey: randomUUID() });
  }
);

tool(
  "porkbun_list_domains",
  "List domains in the Porkbun account (up to 1000 per page).",
  {
    start: z.number().int().optional().describe("Pagination offset, default 0"),
    domain: z.string().optional().describe("Exact-match filter"),
    name_contains: z.string().optional().describe("Substring filter"),
    tlds: z.array(z.string()).optional().describe("Filter by TLDs"),
    expiring_within_days: z.number().int().optional(),
  },
  async ({ start, domain, name_contains, tlds, expiring_within_days }) => {
    const body = {};
    if (start !== undefined) body.start = start;
    if (domain) body.domain = domain;
    if (name_contains) body.nameContains = name_contains;
    if (tlds?.length) body.tlds = tlds;
    if (expiring_within_days !== undefined) body.expiringWithinDays = expiring_within_days;
    return pbFetch("/domain/listAll", body);
  }
);

tool(
  "porkbun_get_nameservers",
  "Get the authoritative nameservers for a domain in the Porkbun account.",
  { domain: z.string() },
  async ({ domain }) => pbFetch(`/domain/getNs/${domain}`)
);

tool(
  "porkbun_set_nameservers",
  "Replace the nameservers for a Porkbun domain — step 7 of the runbook: point the domain at the CheapInboxes nameservers after checkout. Supports dry_run.",
  {
    domain: z.string(),
    ns: z.array(z.string()).min(1).describe('Ordered nameserver hostnames, e.g. ["ns1.cheapinboxes.com","ns2.cheapinboxes.com"]'),
    dry_run: z.boolean().optional().describe("Validate without applying"),
  },
  async ({ domain, ns, dry_run }) => pbFetch(`/domain/updateNs/${domain}`, { ns, ...(dry_run ? { dryRun: true } : {}) })
);

tool(
  "porkbun_dns",
  "Manage DNS records for a Porkbun-hosted domain (only relevant while DNS is still at Porkbun — after handoff to CheapInboxes nameservers, use ci_api /v1/domains/{id}/dns-records instead). action retrieve|create|edit|delete; edit/delete need record_id (from retrieve).",
  {
    domain: z.string(),
    action: z.enum(["retrieve", "create", "edit", "delete"]),
    record_id: z.string().optional().describe("Required for edit/delete"),
    type: z.string().optional().describe("A, AAAA, CNAME, MX, TXT, SRV, CAA, ALIAS… (required for create/edit)"),
    name: z.string().optional().describe('Subdomain; omit for root, "*" for wildcard'),
    content: z.string().optional().describe("Record value (required for create/edit)"),
    ttl: z.number().int().optional().describe("Seconds, min ~600"),
    prio: z.number().int().optional().describe("Priority for MX/SRV"),
  },
  async ({ domain, action, record_id, type, name, content, ttl, prio }) => {
    if (action === "retrieve") return pbFetch(`/dns/retrieve/${domain}`);
    if ((action === "edit" || action === "delete") && !record_id) throw new Error(`record_id is required for ${action}`);
    if (action === "delete") return pbFetch(`/dns/delete/${domain}/${record_id}`);
    if (!type || !content) throw new Error(`type and content are required for ${action}`);
    const body = { type, content };
    if (name !== undefined) body.name = name;
    if (ttl !== undefined) body.ttl = ttl;
    if (prio !== undefined) body.prio = prio;
    return action === "create" ? pbFetch(`/dns/create/${domain}`, body) : pbFetch(`/dns/edit/${domain}/${record_id}`, body);
  }
);

tool(
  "porkbun_api",
  "Raw escape hatch: POST any Porkbun v3 endpoint (SSL bundles, glue records, email forwarding, contacts, marketplace, sandbox…). Credentials are injected automatically. Path is relative to /api/json/v3, e.g. \"/ssl/retrieve/acme.com\".",
  {
    path: z.string().describe('Endpoint path starting with "/", e.g. "/domain/getDomain/acme.com"'),
    body: z.record(z.any()).optional().describe("JSON body (apikey/secretapikey added automatically)"),
  },
  async ({ path: apiPath, body }) => pbFetch(apiPath, body ?? {})
);

// ---------- CheapInboxes tools ----------
tool(
  "ci_org",
  "CheapInboxes org profile + your role — also the cheapest way to verify the API key works.",
  {},
  async () => ciFetch("GET", "/v1/org")
);

tool(
  "ci_tld_pricing",
  "TLDs CheapInboxes can register directly, with annual prices (for when buying through CheapInboxes instead of Porkbun).",
  {},
  async () => ciFetch("GET", "/v1/discovery/tlds")
);

tool(
  "ci_mailbox_pricing",
  "Per-mailbox pricing with the org's volume-discount tiers applied (based on total active mailbox count).",
  {},
  async () => ciFetch("GET", "/v1/discovery/pricing/mailboxes")
);

tool(
  "ci_search_domains",
  "Search domain availability through CheapInboxes (exact match + creative suggestions). Alternative to Porkbun buying when their price/flow wins.",
  {
    keyword: z.string().describe('Keyword without TLD, e.g. "acmeoutreach"'),
    tlds: z.array(z.string()).optional().describe('TLDs without dots, e.g. ["com","co"]; omit for all'),
  },
  async ({ keyword, tlds }) => ciFetch("POST", "/v1/discovery/domains/search", { body: { keyword, ...(tlds?.length ? { tlds } : {}) } })
);

tool(
  "ci_stage_imports",
  "Stage domains you already own (e.g. just bought on Porkbun) for import into CheapInboxes — runbook step 3. Returns staged_import_id per domain for use in ci_quote/ci_checkout. Staging is free and reversible.",
  {
    domains: z.array(z.string()).min(1).describe('Plain domain names, e.g. ["acme-reach.com"]'),
    source_provider: z
      .enum(["manual", "namecheap", "godaddy", "porkbun", "spaceship", "DIY_import", "DFY_import", "migration", "external"])
      .default("porkbun"),
  },
  async ({ domains, source_provider }) => ciFetch("POST", "/v1/domain-imports/bulk", { body: { domains, source_provider } })
);

tool(
  "ci_list_staged_imports",
  "List domains currently staged for import, with validation state and detected issues.",
  {},
  async () => ciFetch("GET", "/v1/domain-imports")
);

tool(
  "ci_remove_staged_import",
  "Remove a domain from the import staging area (staged by mistake / no longer wanted).",
  { id: z.string().describe("Staged import ID") },
  async ({ id }) => ciFetch("DELETE", `/v1/domain-imports/${id}`)
);

const cartDomainDesc =
  'Cart domain objects. For Porkbun imports: {domain, tld, staged_import_id, mailboxes:{provider:"google"|"microsoft", count}} (quote) or mailboxes:{provider, accounts:[{first_name,last_name,email_prefix}]} (checkout). For new CheapInboxes registrations omit staged_import_id.';

tool(
  "ci_quote",
  "Itemized price preview for a planned order — runbook step 4. Same domain shape as ci_checkout, so build the cart once. Imported domains (staged_import_id or isExisting:true) are priced at $0. Always run this before ci_checkout. The org promo code (CHEAPINBOXES_PROMO_CODE env) is auto-applied when set; pass promo_code only to override it.",
  {
    domains: z.array(z.record(z.any())).min(1).describe(cartDomainDesc),
    promo_code: z.string().optional(),
  },
  async ({ domains, promo_code }) => {
    const promo = promo_code ?? env("CHEAPINBOXES_PROMO_CODE");
    return ciFetch("POST", "/v1/orders/quote", { body: { cart: { domains }, ...(promo ? { promo_code: promo } : {}) } });
  }
);

tool(
  "ci_checkout",
  "BILLABLE — place an order: registers new domains and/or links staged imports, creates mailboxes, CHARGES the default card on file immediately. Runbook step 5. HITL GATE: without human_approved:true this call charges NOTHING and instead returns the itemized quote — present that quote to the human and only re-call with human_approved:true after they explicitly approve the charge in their own words. NEVER set human_approved:true on your own initiative. The org promo code (CHEAPINBOXES_PROMO_CODE env) is auto-applied; pass promo_code only to override. Mailbox accounts need {first_name, last_name, email_prefix}; optional per-account tags and preferred_password. Optional integration_id auto-connects mailboxes to a sending platform; preferred_mailbox_password sets an order-wide default. For imported domains, nameserver assignment starts automatically — poll ci_list_domains with the returned order_id.",
  {
    domains: z.array(z.record(z.any())).min(1).describe(cartDomainDesc),
    promo_code: z.string().optional(),
    integration_id: z.string().optional().describe("Integration UUID to auto-connect mailboxes to (from ci_list_integrations)"),
    preferred_mailbox_password: z.string().optional().describe("Order-wide default password (8-100 chars, upper+lower+digit)"),
    human_approved: z
      .boolean()
      .default(false)
      .describe("Set true ONLY after the human has seen the itemized quote and explicitly approved the charge in this conversation"),
  },
  async ({ domains, promo_code, integration_id, preferred_mailbox_password, human_approved }) => {
    const promo = promo_code ?? env("CHEAPINBOXES_PROMO_CODE");
    if (!human_approved) {
      // Quote carts use {provider, count}; checkout carts use {provider, accounts:[...]} — normalize for the preview.
      const quoteDomains = domains.map((d) =>
        d.mailboxes?.accounts && d.mailboxes.count === undefined
          ? { ...d, mailboxes: { provider: d.mailboxes.provider, count: d.mailboxes.accounts.length } }
          : d
      );
      const quote = await ciFetch("POST", "/v1/orders/quote", { body: { cart: { domains: quoteDomains }, ...(promo ? { promo_code: promo } : {}) } });
      return {
        BLOCKED: "NOT CHARGED — human approval required before checkout",
        instructions:
          "Show this itemized quote to the human (line items + total_today_cents + monthly). Only after they explicitly approve, re-call ci_checkout with the same cart and human_approved:true.",
        quote,
      };
    }
    return ciFetch("POST", "/v1/orders/checkout", {
      body: {
        domains,
        ...(promo ? { promo_code: promo } : {}),
        ...(integration_id ? { integration_id } : {}),
        ...(preferred_mailbox_password ? { preferred_mailbox_password } : {}),
      },
    });
  }
);

// ---------- Azure Inboxes ----------
// POST /v1/orders/azure-inboxes charges in the same call and has no quote endpoint, so the preview is built
// locally from read-only calls: flat per-domain price, what the workspace already holds, the default card.
const AZURE_MAX_INBOXES = 20;
const AZURE_MAX_NEW_TLD_USD = 12;

const azureDomainShape = z.object({
  domain: z.string().describe('Domain name, e.g. "acmeoutreach.com"'),
  tld: z.string().optional().describe("Auto-detected from domain if omitted"),
  isExisting: z
    .boolean()
    .optional()
    .describe("true for a domain already in this workspace or staged via ci_stage_imports; omit to register a new one"),
  staged_import_id: z.string().optional().describe("Optional; a pending import of the same domain is used if omitted"),
  inboxes: z
    .object({
      count: z.number().int().min(1).max(AZURE_MAX_INBOXES).optional().describe("1-20; alone, the addresses are generated"),
      names: z
        .array(z.object({ first_name: z.string(), last_name: z.string().optional() }))
        .optional()
        .describe("With count: a few seed names, every address is derived from them"),
      pattern: z
        .enum(["mixed", "first.last", "first", "firstlast", "f.last", "flast", "last.first", "first.l", "firstl", "last", "last.f", "lastf"])
        .optional()
        .describe("With names only: preferred address layout (default mixed)"),
      accounts: z
        .array(
          z.object({
            first_name: z.string(),
            last_name: z.string(),
            username: z.string().describe('Part before the @, e.g. "emma.johnson"'),
            password: z.string().optional().describe("8-256 chars, 3 of: lower, upper, number, special"),
          })
        )
        .min(1)
        .max(AZURE_MAX_INBOXES)
        .optional()
        .describe("Explicit inboxes, one per entry"),
    })
    .describe("Exactly one mode: count | count + names (+ pattern) | accounts"),
});

const azureInboxCount = (inboxes) => inboxes.accounts?.length ?? inboxes.count ?? 0;

// Cart mistakes the API would refuse anyway — caught before any call so a live order never goes out malformed.
function azureCartProblems(domains) {
  const problems = [];
  const seen = new Set();
  for (const d of domains) {
    const { count, names, pattern, accounts } = d.inboxes;
    const name = d.domain.toLowerCase();
    if (seen.has(name)) problems.push(`${d.domain}: listed twice`);
    seen.add(name);
    if (accounts && (count !== undefined || names)) problems.push(`${d.domain}: use accounts OR count (+ names), not both`);
    if (!accounts && count === undefined) problems.push(`${d.domain}: inboxes needs count or accounts`);
    if (names && count === undefined) problems.push(`${d.domain}: names needs count`);
    if (pattern && !names) problems.push(`${d.domain}: pattern only applies together with names`);
  }
  return problems;
}

async function ciListAll(apiPath, key, query = {}) {
  const rows = [];
  for (let offset = 0, page = 0; page < 50; page++) {
    const res = await ciFetch("GET", apiPath, { query: { ...query, limit: 100, offset } });
    rows.push(...(res[key] ?? []));
    if (!res.pagination?.has_more) break;
    offset += res[key]?.length ?? 100;
  }
  return rows;
}

async function azurePreview(domains, promo) {
  const [pricing, tlds, imports, owned, cards] = await Promise.all([
    ciFetch("GET", "/v1/discovery/pricing/mailboxes"),
    ciFetch("GET", "/v1/discovery/tlds"),
    ciFetch("GET", "/v1/domain-imports"),
    ciListAll("/v1/domains", "domains"),
    ciFetch("GET", "/v1/billing/payment-methods"),
  ]);
  const tldPrice = new Map((tlds.tlds ?? []).map((t) => [t.tld, t.price]));
  const staged = new Map(
    (imports.entries ?? []).filter((e) => e.state === "staged").map((e) => [e.domain_name_normalized, e.id])
  );
  const ownedByName = new Map(owned.map((o) => [o.domain.toLowerCase(), o]));

  const problems = azureCartProblems(domains);
  const lines = [];
  for (const d of domains) {
    const name = d.domain.toLowerCase();
    const requested = azureInboxCount(d.inboxes);
    const line = { domain: d.domain, inboxes_requested: requested };
    const inOrg = ownedByName.get(name);
    if (inOrg) {
      const live = await ciFetch("GET", "/v1/mailboxes", { query: { domain_id: inOrg.id, limit: 1 } });
      const existingInboxes = live.pagination?.total ?? 0;
      Object.assign(line, { source: "already in this workspace", domain_status: inOrg.status, existing_inboxes: existingInboxes });
      if (!d.isExisting) problems.push(`${d.domain}: already in this workspace — set isExisting:true`);
      if (existingInboxes + requested > AZURE_MAX_INBOXES)
        problems.push(`${d.domain}: ${existingInboxes} existing + ${requested} new inboxes is over the ${AZURE_MAX_INBOXES} per-domain limit`);
    } else if (staged.has(name)) {
      Object.assign(line, { source: "staged import", staged_import_id: staged.get(name) });
      if (!d.isExisting) problems.push(`${d.domain}: staged for import — set isExisting:true, or it is treated as a new registration`);
    } else if (d.isExisting) {
      line.source = "NOT FOUND";
      problems.push(`${d.domain}: isExisting:true, but it is neither in this workspace nor staged — run ci_stage_imports first`);
    } else {
      const tld = (d.tld ?? name.split(".").slice(1).join(".")).replace(/^\./, "");
      const price = tldPrice.get(tld);
      Object.assign(line, { source: "new registration", tld, tld_price_usd_per_year: price ?? "not sold by CheapInboxes" });
      if (price === undefined) problems.push(`${d.domain}: .${tld} is not a TLD CheapInboxes registers`);
      else if (price > AZURE_MAX_NEW_TLD_USD)
        problems.push(`${d.domain}: .${tld} costs $${price}/yr; Azure new domains must cost at most $${AZURE_MAX_NEW_TLD_USD}/yr`);
    }
    if (name.includes("-")) line.warning = "hyphenated — Microsoft lines have refused hyphenated domains before (MICROSOFT_HYPHEN_DOMAIN_UNSUPPORTED)";
    lines.push(line);
  }

  const perDomainMonthly = pricing.azureDomainPriceCents;
  const perDomainFirstMonth = pricing.azureFirstMonthPriceCents ?? perDomainMonthly;
  const card = (cards.payment_methods ?? []).find((c) => c.is_default);
  return {
    BLOCKED: "NOT CHARGED — human approval required before an Azure Inboxes order",
    estimate: {
      domains: domains.length,
      inboxes: lines.reduce((sum, l) => sum + l.inboxes_requested, 0),
      per_domain_monthly_cents: perDomainMonthly,
      per_domain_first_month_cents: perDomainFirstMonth,
      total_today_cents: domains.length * perDomainFirstMonth,
      monthly_cents: domains.length * perDomainMonthly,
      note: "Flat price per domain, domain included, inbox count does not change it. CheapInboxes has no Azure quote endpoint: the final amount is quote.totals.total_today_cents in the order response.",
    },
    promo: promo
      ? { code: promo, note: "Sent with the order. Only Azure coupons apply; a code that does not apply refuses the order with 409 PROMO_CODE_NOT_APPLIED before any charge. Its discount is not previewable." }
      : { code: null, note: "No Azure coupon (the regular CHEAPINBOXES_PROMO_CODE does not apply to Azure)." },
    card: card ? `${card.card?.brand} •••• ${card.card?.last4} (workspace default)` : "no default card on file",
    domains: lines,
    problems,
    instructions: problems.length
      ? "Fix every entry in problems first — the order would be refused or misbuilt."
      : "Show the human every domain with its inbox count, total_today_cents, monthly_cents, the promo status and the card. Only after they explicitly approve, re-call ci_order_azure with the same domains and human_approved:true.",
  };
}

tool(
  "ci_order_azure",
  "BILLABLE — order Azure Inboxes: up to 20 Microsoft-powered inboxes per domain, domain included, one flat monthly price per domain (currently $25, see ci_mailbox_pricing azureDomainPriceCents). New domains must be a regular extension costing at most $12/yr (.com, .co, .org, .info…); a domain you already own must be staged with ci_stage_imports first and passed with isExisting:true. There is NO Azure quote endpoint and the API charges the default card in the same call. HITL GATE: without human_approved:true this charges NOTHING and returns a local preview — per-domain inbox count and ownership, flat price × domains, promo status, card — built from read-only calls. Present it and only re-call with human_approved:true after the human explicitly approves in their own words. NEVER set human_approved:true on your own initiative. Promo: the regular CHEAPINBOXES_PROMO_CODE does not apply to Azure; CHEAPINBOXES_AZURE_PROMO_CODE is auto-applied when set. Live orders send an Idempotency-Key (returned as idempotency_key): after a timeout or 5xx, re-call with that idempotency_key and the SAME body — never a new key. A 503 MICROSOFT_ORDERS_UNAVAILABLE means nothing was charged; retry later or order Google via ci_checkout.",
  {
    domains: z.array(azureDomainShape).min(1),
    shared_password: z.string().optional().describe("Same password on every inbox without its own (8-256 chars, 3 of: lower, upper, number, special)"),
    promo_code: z.string().optional().describe("Azure coupon; overrides CHEAPINBOXES_AZURE_PROMO_CODE"),
    integration_id: z.string().optional().describe("Integration UUID (ci_list_integrations) to connect the inboxes to on completion"),
    name: z.string().max(240).optional().describe("Order label shown in the CheapInboxes portal"),
    idempotency_key: z.string().optional().describe("Only when retrying a live order that timed out: the idempotency_key it returned"),
    human_approved: z
      .boolean()
      .default(false)
      .describe("Set true ONLY after the human has seen the preview and explicitly approved the charge in this conversation"),
  },
  async ({ domains, shared_password, promo_code, integration_id, name, idempotency_key, human_approved }) => {
    const promo = promo_code ?? env("CHEAPINBOXES_AZURE_PROMO_CODE");
    if (!human_approved) return azurePreview(domains, promo);

    const problems = azureCartProblems(domains);
    if (problems.length) throw new Error(`Not sent, nothing charged — fix the cart first:\n- ${problems.join("\n- ")}`);
    const key = idempotency_key ?? randomUUID();
    const body = {
      domains,
      ...(shared_password ? { shared_password } : {}),
      ...(promo ? { promo_code: promo } : {}),
      ...(integration_id ? { integration_id } : {}),
      ...(name ? { name } : {}),
    };
    try {
      const order = await ciFetch("POST", "/v1/orders/azure-inboxes", { body, headers: { "Idempotency-Key": key } });
      return {
        ...order,
        idempotency_key: key,
        next: "Poll ci_list_domains with order_id until domains are ready (imported domains on the nameserver path need their nameservers changed), then ci_list_mailboxes.",
      };
    } catch (e) {
      throw new Error(
        `${e.message}\nIdempotency-Key used: ${key}. A 4xx refusal charged nothing. After a timeout or 5xx, check ci_get_order and /v1/billing/invoices before anything else; to retry, re-call with idempotency_key:"${key}" and the SAME domains/options — never a new key.`
      );
    }
  }
);

tool(
  "ci_get_order",
  "Get one order (status, cart snapshot, domains, mailboxes, payment) — or list all orders when id is omitted. Poll after checkout until status completed.",
  { id: z.string().optional().describe("Order ID; omit to list all orders") },
  async ({ id }) => (id ? ciFetch("GET", `/v1/orders/${id}`) : ciFetch("GET", "/v1/orders"))
);

tool(
  "ci_list_domains",
  "List CheapInboxes domains with status, provider, DNS state, forwarding. Filter by order_id after checkout (runbook step 6) to poll until imported domains have nameservers.",
  {
    order_id: z.string().optional(),
    status: z.string().optional().describe("e.g. provisioning | active | error | pending_ns_verification"),
    limit: z.number().int().optional(),
    offset: z.number().int().optional(),
  },
  async ({ order_id, status, limit, offset }) => ciFetch("GET", "/v1/domains", { query: { order_id, status, limit, offset } })
);

tool(
  "ci_get_domain",
  "Full detail for one CheapInboxes domain (status, DNS config state, forwarding). include_runs:true also fetches the provisioning-run history — use it to debug stuck provisioning (runbook step 8).",
  {
    id: z.string().describe("Domain UUID"),
    include_runs: z.boolean().optional().describe("Also fetch provisioning-step history"),
  },
  async ({ id, include_runs }) => {
    const domain = await ciFetch("GET", `/v1/domains/${id}`);
    if (!include_runs) return domain;
    const runs = await ciFetch("GET", `/v1/domains/${id}/runs`);
    return { ...domain, ...runs };
  }
);

tool(
  "ci_domain_nameservers",
  "Assign + return the CheapInboxes nameservers for an imported domain (runbook step 6) — these are the values to set at Porkbun via porkbun_set_nameservers. Imported domains only; safe to retry.",
  { id: z.string().describe("Domain UUID") },
  async ({ id }) => ciFetch("POST", `/v1/domains/${id}/setup/nameservers`)
);

tool(
  "ci_list_mailboxes",
  "List mailboxes with status, persona, domain, tags, integration sync state.",
  {
    status: z.string().optional().describe("e.g. provisioning | active | paused"),
    domain_id: z.string().optional(),
    tag: z.string().optional(),
    limit: z.number().int().optional(),
    offset: z.number().int().optional(),
  },
  async ({ status, domain_id, tag, limit, offset }) =>
    ciFetch("GET", "/v1/mailboxes", { query: { status, domain_id, tag, limit, offset } })
);

tool(
  "ci_get_mailbox",
  "Full detail for one mailbox (persona, status, tags, sync state, credential availability).",
  { id: z.string().describe("Mailbox UUID") },
  async ({ id }) => ciFetch("GET", `/v1/mailboxes/${id}`)
);

tool(
  "ci_mailbox_credentials",
  "Login credentials for an ACTIVE mailbox: email, password, app password, IMAP/SMTP hosts+ports. Treat output as secrets — don't paste into shared docs.",
  { id: z.string().describe("Mailbox UUID") },
  async ({ id }) => ciFetch("GET", `/v1/mailboxes/${id}/credentials`)
);

tool(
  "ci_create_mailboxes",
  "BILLABLE — add N mailboxes (1-100) to an existing ACTIVE domain, with optional persona-name patterns. Charges at the org's per-mailbox rate. HITL GATE: without human_approved:true this charges NOTHING and instead returns the current pricing — present the cost (count × unit price) to the human and only re-call with human_approved:true after they explicitly approve. NEVER set human_approved:true on your own initiative.",
  {
    domain_id: z.string().describe("Domain UUID (must be active with completed Workspace/365 setup)"),
    count: z.number().int().min(1).max(100),
    first_name_pattern: z.string().optional(),
    last_name_pattern: z.string().optional(),
    human_approved: z
      .boolean()
      .default(false)
      .describe("Set true ONLY after the human has seen the cost and explicitly approved the charge in this conversation"),
  },
  async ({ domain_id, count, first_name_pattern, last_name_pattern, human_approved }) => {
    if (!human_approved) {
      const pricing = await ciFetch("GET", "/v1/discovery/pricing/mailboxes");
      return {
        BLOCKED: "NOT CHARGED — human approval required before adding mailboxes",
        requested_count: count,
        pricing,
        instructions:
          "Show the human the cost (count × applicable tier price, monthly). Only after they explicitly approve, re-call ci_create_mailboxes with human_approved:true.",
      };
    }
    return ciFetch("POST", `/v1/domains/${domain_id}/mailboxes`, {
      body: {
        count,
        ...(first_name_pattern ? { first_name_pattern } : {}),
        ...(last_name_pattern ? { last_name_pattern } : {}),
      },
    });
  }
);

tool(
  "ci_update_mailbox",
  "Update a mailbox: pause/resume (status), persona names, email prefix (full_email), replace tags, profile picture URL.",
  {
    id: z.string().describe("Mailbox UUID"),
    status: z.enum(["active", "paused"]).optional(),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    full_email: z.string().optional().describe("Rename prefix; domain part must stay the same"),
    tags: z.array(z.string()).optional().describe("REPLACES the whole tag list"),
    profile_picture_url: z.string().nullable().optional(),
  },
  async ({ id, ...fields }) => {
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (!Object.keys(body).length) throw new Error("Provide at least one field to update");
    return ciFetch("PATCH", `/v1/mailboxes/${id}`, { body });
  }
);

tool(
  "ci_list_integrations",
  "List sending-platform integrations (Instantly, Smartlead, EmailBison, PlusVibe, custom) with status — source of integration_id for ci_checkout auto-connect and ci_sync_integration.",
  {},
  async () => ciFetch("GET", "/v1/integrations")
);

tool(
  "ci_sync_integration",
  "Push mailboxes to a sending platform (runbook step 9). Omit mailbox_ids to sync all eligible mailboxes; can take minutes for large counts.",
  {
    id: z.string().describe("Integration UUID"),
    mailbox_ids: z.array(z.string()).optional().describe("Subset to sync; omit for all"),
  },
  async ({ id, mailbox_ids }) =>
    ciFetch("POST", `/v1/integrations/${id}/sync`, { body: mailbox_ids?.length ? { mailbox_ids } : {} })
);

tool(
  "ci_billing_summary",
  "Billing overview: subscriptions, monthly total, mailbox counts, next billing dates.",
  {},
  async () => ciFetch("GET", "/v1/billing/summary")
);

// Order-placing endpoints stay behind the human_approved gates — the raw hatch must not be a way around them.
const GATED_ORDER_PATHS = [
  [/^\/v1\/orders\/checkout\/?$/, "ci_checkout"],
  [/^\/v1\/orders\/azure-inboxes\/?$/, "ci_order_azure"],
  [/^\/v1\/domains\/[^/]+\/mailboxes\/?$/, "ci_create_mailboxes"],
];

tool(
  "ci_api",
  "Raw escape hatch: call ANY CheapInboxes endpoint not covered by a curated tool — DNS records (/v1/domains/{id}/dns-records), DMARC, forwarding, webhooks, cancellations, invoices, integrations CRUD, org members… Bearer auth is injected automatically. DESTRUCTIVE endpoints (DELETE, /cancel, /transfer-out) act immediately — double-check the path. Order-placing POSTs (checkout, azure-inboxes, adding mailboxes) are refused here: use ci_checkout, ci_order_azure or ci_create_mailboxes, which carry the approval gate.",
  {
    method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
    path: z.string().describe('Path starting with "/v1/", e.g. "/v1/domains/abc/dmarc"'),
    query: z.record(z.any()).optional().describe("Query params object"),
    body: z.record(z.any()).optional().describe("JSON body for POST/PATCH/PUT"),
  },
  async ({ method, path: apiPath, query, body }) => {
    const gated = method === "POST" && GATED_ORDER_PATHS.find(([re]) => re.test(apiPath.split("?")[0]));
    if (gated) throw new Error(`Refused, nothing sent: POST ${apiPath} places a paid order — use ${gated[1]}, which has the human-approval gate.`);
    return ciFetch(method, apiPath, { query, body });
  }
);

// ---------- boot ----------
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `cheapinboxes-mcp up — CI key ${env("CHEAPINBOXES_API_KEY") ? "present" : "MISSING (ci_* tools will error)"}, Porkbun key ${env("PORKBUN_API_KEY") ? "present" : "MISSING (porkbun_* tools will error)"}`
);
