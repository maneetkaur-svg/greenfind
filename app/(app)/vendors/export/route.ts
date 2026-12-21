import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient, getMe } from '@/lib/supabase/server';
import { vendorTier, TIER_LABEL } from '@/lib/vendorTier';
import { SECTIONS, type Field } from '@/lib/schema';

const SOURCE_LABEL: Record<string, string> = {
  import: 'Import', manual: 'Internal', public_form: 'External',
  public_form_full: 'External (complete form)', old_portal: 'Old GreenFind Portal',
};

type Rec = Record<string, unknown>;
type Summary = {
  id: string; company_id: string; site_code: string; legacy_vendor_code: string | null;
  company_code: string | null; source: string | null; added_by_name: string | null;
  updated_at: string | null; migrated_from_portal: boolean | null;
  core_complete: boolean; banking_complete: boolean; legal_name: string; gstin: string | null;
  services_text: string | null;
};

/** A cell that starts with = + @ would be run as a formula by Excel, and
 *  vendor-typed text must never do that, so it is shown as plain text. */
function csvCell(v: unknown): string {
  let s = String(v ?? '');
  if (/^[=+@]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One cell's text. A missing value is always an empty cell, never "null". */
function fmt(v: unknown, f?: Field): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.map(x => fmt(x)).filter(Boolean).join('; ');
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  const opt = f?.options?.find(([code]) => code === s);
  return opt ? opt[1] : s;
}

/** Read every row for a list of site ids, in small batches so neither the
 *  URL nor Supabase's 1000-row page limit silently drops vendors. */
async function fetchFor(supabase: SupabaseClient, table: string, select: string,
                        idCol: string, ids: string[], extra?: (q: any) => any): Promise<Rec[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: Rec[] = [];
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    for (let from = 0; ; from += 1000) {
      let q = supabase.from(table).select(select).in(idCol, chunk);
      if (extra) q = extra(q);
      const { data, error } = await q.range(from, from + 999);
      if (error) throw new Error(`${table}: ${error.message}`);
      out.push(...((data ?? []) as unknown as Rec[]));
      if (!data || data.length < 1000) break;
    }
  }
  return out;
}

function groupBy(rows: Rec[], key: string): Map<string, Rec[]> {
  const m = new Map<string, Rec[]>();
  for (const r of rows) {
    const k = String(r[key]);
    (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  }
  return m;
}

/** Same filter shape as the vendor list page itself, so "Export" always
 *  matches exactly what's currently on screen. The columns are every field
 *  on the vendor form (all sections, whatever the industry), plus contacts,
 *  plants, geography, service categories, MOQ and each document's details.
 *  Anything a vendor has not filled in is an empty cell: the column is always
 *  there. */
export async function GET(request: NextRequest) {
  const me = await getMe();
  if (!me) return new NextResponse('Not signed in.', { status: 401 });

  const { searchParams } = new URL(request.url);
  const q = searchParams.get('q') ?? '';
  const industryParam = searchParams.get('industry') ?? '';
  const state = searchParams.get('state') ?? '';
  const sourceParam = searchParams.get('source') ?? '';
  const addedByParam = searchParams.get('addedBy') ?? '';

  const industries = industryParam.split(',').filter(Boolean);
  const sources = sourceParam.split(',').filter(Boolean);
  const addedBys = addedByParam.split(',').filter(Boolean);
  const realIndustries = industries.filter(i => i !== 'unclassified');
  const wantsUnclassified = industries.includes('unclassified');

  const supabase = await createClient();

  try {
    // 1. The filtered list, paged so a long vendor list is never cut at 1000.
    const summaries: Summary[] = [];
    for (let from = 0; ; from += 1000) {
      let query = supabase.from('site_summary').select(
        'id, company_id, site_code, legacy_vendor_code, company_code, legal_name, gstin, services_text, source, added_by_name, updated_at, migrated_from_portal, core_complete, banking_complete'
      ).order('updated_at', { ascending: false }).order('site_code');
      if (industries.length) {
        if (wantsUnclassified && realIndustries.length)
          query = query.or(`industry.is.null,industry.in.(${realIndustries.join(',')})`);
        else if (wantsUnclassified) query = query.is('industry', null);
        else query = query.in('industry', realIndustries);
      }
      if (state) query = query.eq('state', state);
      const { data, error } = await query.range(from, from + 999);
      if (error) throw new Error(error.message);
      summaries.push(...((data ?? []) as unknown as Summary[]));
      if (!data || data.length < 1000) break;
    }

    let rows = summaries;
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter(r =>
        `${r.legal_name} ${r.gstin ?? ''} ${r.site_code} ${r.legacy_vendor_code ?? ''} ${r.services_text ?? ''}`
          .toLowerCase().includes(needle));
    }
    if (sources.length) rows = rows.filter(r => !!r.source && sources.includes(r.source));
    if (addedBys.length) rows = rows.filter(r => !!r.added_by_name && addedBys.includes(r.added_by_name));

    const siteIds = rows.map(r => r.id);
    const companyIds = [...new Set(rows.map(r => r.company_id))];

    // 2. Everything that hangs off those vendors.
    const [sites, companies, contacts, ops, certs, geo, siteCats, siteSubs, docs, cats, subs, docTypes] = await Promise.all([
      fetchFor(supabase, 'vendor_site', '*', 'id', siteIds),
      fetchFor(supabase, 'company', '*', 'id', companyIds),
      fetchFor(supabase, 'site_contact', '*', 'site_id', siteIds),
      fetchFor(supabase, 'site_operations', '*', 'site_id', siteIds),
      fetchFor(supabase, 'site_certificate_data', '*', 'site_id', siteIds),
      fetchFor(supabase, 'site_geography', 'site_id, state', 'site_id', siteIds),
      fetchFor(supabase, 'site_service_category', 'site_id, category_id', 'site_id', siteIds),
      fetchFor(supabase, 'site_service_subcategory', 'site_id, subcategory_id', 'site_id', siteIds),
      fetchFor(supabase, 'site_document',
        'site_id, doc_type, file_name, doc_number, issued_on, valid_until, uploaded_at', 'site_id', siteIds,
        qq => qq.is('superseded_at', null)),
      supabase.from('service_category').select('id, label').then(r => (r.data ?? []) as Rec[]),
      supabase.from('service_subcategory').select('id, label').then(r => (r.data ?? []) as Rec[]),
      supabase.from('document_type').select('code, label, sort').order('sort').then(r => (r.data ?? []) as Rec[]),
    ]);

    const siteById = new Map(sites.map(s => [String(s.id), s]));
    const companyById = new Map(companies.map(c => [String(c.id), c]));
    const contactsBy = groupBy(contacts, 'site_id');
    const opsBy = new Map(ops.map(o => [String(o.site_id), o]));
    const certBy = new Map(certs.map(c => [String(c.site_id), c]));
    const geoBy = groupBy(geo, 'site_id');
    const siteCatBy = groupBy(siteCats, 'site_id');
    const siteSubBy = groupBy(siteSubs, 'site_id');
    const docsBy = groupBy(docs, 'site_id');
    const catLabel = new Map(cats.map(c => [String(c.id), String(c.label)]));
    const subLabel = new Map(subs.map(c => [String(c.id), String(c.label)]));

    // Plants repeat once per plant, so as many blocks as the biggest vendor has.
    const plantsOf = (siteId: string): Rec[] => {
      const p = siteById.get(siteId)?.plants;
      return Array.isArray(p) ? (p as Rec[]) : [];
    };
    const maxPlants = Math.max(1, ...rows.map(r => plantsOf(r.id).length));

    // 3. Columns. Each is a header plus a function that reads one vendor.
    type Col = { header: string; get: (r: Summary) => string };
    const cols: Col[] = [
      { header: 'Site code', get: r => r.site_code },
      { header: 'Legacy vendor code', get: r => r.legacy_vendor_code ?? '' },
      { header: 'Company code', get: r => r.company_code ?? '' },
      { header: 'Status', get: r => TIER_LABEL[vendorTier(r.core_complete, r.banking_complete)] },
      { header: 'Source', get: r => (r.source ? (SOURCE_LABEL[r.source] ?? r.source) : '') },
      { header: 'Added by', get: r => r.added_by_name ?? '' },
      { header: 'Imported from old portal', get: r => fmt(r.migrated_from_portal) },
      { header: 'Last updated', get: r => (r.updated_at ? String(r.updated_at).slice(0, 10) : '') },
    ];

    const tableOf = (r: Summary, table: string): Rec =>
      table === 'company' ? (companyById.get(r.company_id) ?? {})
        : table === 'vendor_site' ? (siteById.get(r.id) ?? {})
        : table === 'site_operations' ? (opsBy.get(r.id) ?? {})
        : (certBy.get(r.id) ?? {});

    // Every field of every section on the vendor form, in form order.
    const seen = new Set<string>();
    for (const s of SECTIONS) {
      for (const f of s.fields) {
        const id = `${s.table}.${f.key}`;
        if (seen.has(id)) continue;
        seen.add(id);
        cols.push({ header: `${s.label}: ${f.label}`, get: r => fmt(tableOf(r, s.table)[f.key], f) });
      }
    }

    // Columns the database holds for the same forms but the schema list omits.
    const extras: [string, string, string][] = [
      ['company', 'how_heard_about_fitsol', 'KYB: How did you hear about Fitsol?'],
      ['company', 'first_time_with_fitsol', 'KYB: First time working with Fitsol'],
      ['site_operations', 'vehicle_types', 'Fleet: Vehicle types'],
    ];
    for (const [table, key, header] of extras)
      cols.push({ header, get: r => fmt(tableOf(r, table)[key]) });

    // Contacts: three slots, always present.
    for (const rank of [1, 2, 3]) {
      const c = (r: Summary) => (contactsBy.get(r.id) ?? []).find(x => Number(x.rank) === rank) ?? {};
      for (const [k, label] of [['name', 'Name'], ['designation', 'Designation'], ['mobile', 'Mobile'], ['email', 'Email']] as const)
        cols.push({ header: `Contact ${rank}: ${label}`, get: r => fmt(c(r)[k]) });
    }

    // Plant blocks.
    for (let i = 0; i < maxPlants; i++) {
      const p = (r: Summary) => plantsOf(r.id)[i] ?? {};
      for (const [k, label] of [
        ['name', 'Plant name'], ['product', 'Product produced here'], ['address_line1', 'Address'],
        ['city', 'City'], ['state', 'State'], ['pincode', 'Pincode'], ['gstin', 'GSTIN'],
        ['contact_name', 'Contact name'], ['contact_mobile', 'Contact mobile'], ['contact_email', 'Contact email'],
      ] as const)
        cols.push({ header: `Plant ${i + 1}: ${label}`, get: r => fmt(p(r)[k]) });
    }

    // Geography, categories and per-product MOQ.
    cols.push({ header: 'Serviceable geography: States', get: r =>
      (geoBy.get(r.id) ?? []).map(g => String(g.state)).sort().join('; ') });
    cols.push({ header: 'Service categories: Categories', get: r =>
      (siteCatBy.get(r.id) ?? []).map(c => catLabel.get(String(c.category_id)) ?? '').filter(Boolean).sort().join('; ') });
    cols.push({ header: 'Service categories: Sub-categories', get: r =>
      (siteSubBy.get(r.id) ?? []).map(c => subLabel.get(String(c.subcategory_id)) ?? '').filter(Boolean).sort().join('; ') });
    cols.push({ header: 'Operational Capacity: MOQ by product', get: r => {
      const m = opsBy.get(r.id)?.moq_by_subcategory;
      if (!m || typeof m !== 'object') return '';
      return Object.entries(m as Record<string, unknown>)
        .map(([id, qty]) => `${subLabel.get(id) ?? id}: ${qty}`).join('; ');
    } });

    // Documents: file, number and expiry for every document type, always present.
    for (const t of docTypes) {
      const code = String(t.code), label = String(t.label);
      const mine = (r: Summary) => (docsBy.get(r.id) ?? []).filter(d => d.doc_type === code);
      cols.push({ header: `Document, ${label}: File`, get: r => mine(r).map(d => fmt(d.file_name)).join('; ') });
      cols.push({ header: `Document, ${label}: Number`, get: r => mine(r).map(d => fmt(d.doc_number)).filter(Boolean).join('; ') });
      cols.push({ header: `Document, ${label}: Valid until`, get: r => mine(r).map(d => fmt(d.valid_until)).filter(Boolean).join('; ') });
    }

    const bom = '﻿';
    const csv = bom + [cols.map(c => c.header), ...rows.map(r => cols.map(c => c.get(r)))]
      .map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';

    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="vendors-full-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  } catch (e) {
    return new NextResponse('Could not build the export: ' + (e instanceof Error ? e.message : String(e)), { status: 500 });
  }
}
