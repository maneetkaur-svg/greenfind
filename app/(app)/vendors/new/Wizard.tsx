'use client';
import { useState, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import FieldGrid from '../FieldGrid';
import PlantBlocks, { blankPlant, type Plant } from '../PlantBlocks';
import { SECTIONS, type Field } from '@/lib/schema';
import { REGIONS, STATES, RX, ONBOARD_ENTITY_TYPES, panFromGstin, stateFromGstin } from '@/lib/constants';
import { createVendor, lookupCompany, type LookupResult } from './actions';
import { uploadStaffDocument } from '@/lib/clientDocumentUpload';
import { fileValidationError, MAX_FILE_BYTES_DIRECT } from '@/lib/fileUpload';

export type Cat = { id: string; industry: string; code: string; label: string;
                    subs: { id: string; label: string }[] };

export type DocRule = {
  industry: string; level: string; code: string; label: string;
  applies_to: string | null; expiry_tracked: boolean;
  uploaded_by_party: string; sort: number;
};

/** A file chosen during the wizard. Held in the browser until the vendor
 *  exists, because a document needs a site to belong to. */
type Pending = { file: File; number: string; validUntil: string };

type Vals = Record<string, unknown>;
const sec = (id: string) => SECTIONS.find(s => s.id === id)!;
const blank = { name: '', designation: '', mobile: '', email: '' };
/* Document types asked for right where their field lives — GST, PAN and
   Udyam under Company & KYB, CTO/EPR under Facility, cancelled cheque under
   Payments. The Documents section only summarises these, plus leftovers. */
const CONTEXTUAL_DOC_CODES = ['gst', 'pan', 'udyam', 'cheque', 'cto', 'epr'];
// Agreements (the NDA) come later, after onboarding — never asked for here.
const LATER_DOC_CODES = ['nda'];
const ENTITY_NEEDS_CIN = ['pvt_ltd', 'public_ltd', 'llp'];

export default function Wizard({ cats, docRules }: { cats: Cat[]; docRules: DocRule[] }) {
  const router = useRouter();

  const [step, setStep] = useState(0);
  const [company, setCompany] = useState<Vals>({ is_msme: false });
  const [site, setSite] = useState<Vals>({ is_registered_address: true });
  const [ops, setOps] = useState<Vals>({});
  const [certs, setCerts] = useState<Vals>({});
  const [contacts, setContacts] = useState([{ ...blank }, { ...blank }, { ...blank }]);
  const [showThirdContact, setShowThirdContact] = useState(false);
  const [signatorySameAsPoc, setSignatorySameAsPoc] = useState(true);
  const [plants, setPlants] = useState<Plant[]>([]);
  const [geo, setGeo] = useState<string[]>([]);
  const [openRegions, setOpenRegions] = useState<string[]>([]);
  const [pickedCats, setPickedCats] = useState<string[]>([]);
  const [pickedSubs, setPickedSubs] = useState<string[]>([]);
  const [lookup, setLookup] = useState<LookupResult | null>(null);
  const [linkTo, setLinkTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [files, setFiles] = useState<Record<string, Pending>>({});
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState('');
  const [customIndustryMode, setCustomIndustryMode] = useState(false);
  const [customIndustryText, setCustomIndustryText] = useState('');
  /* Extra, freely-labelled documents added from the Documents step's
     "+ Add more documents" — each becomes its own 'other'-type upload,
     none of them superseding each other (see sql/15_other_document_type.sql). */
  const [extraFiles, setExtraFiles] = useState<{ id: string; label: string; file: File | null }[]>([]);
  const [addingExtra, setAddingExtra] = useState(false);

  const gstin = String(site.gstin ?? '');
  const pan = panFromGstin(gstin);
  const gstState = stateFromGstin(gstin);
  const gstinBad = gstin.length > 0 && !RX.gstin.test(gstin.toUpperCase());
  const industry = String(site.industry ?? '');
  const linked = !!linkTo;
  // Narrowed once, so the union does not have to be re-checked at every use.
  const parent = lookup && lookup.found ? lookup : null;
  const sameAsRegistered = site.is_registered_address !== false;
  const opsSec = industry === 'transportation' ? 'fleet' : 'operations';
  const plantCount = Math.min(50, Math.max(0, Math.floor(Number(site.plant_count) || 0)));

  // The plant block repeats exactly as many times as "How many plants?"
  // says — add or remove blank entries as that number changes, but only
  // while the plant address is actually being asked for.
  useEffect(() => {
    if (sameAsRegistered) { setPlants([]); return; }
    setPlants(prev => {
      if (prev.length === plantCount) return prev;
      const next = prev.slice(0, plantCount);
      while (next.length < plantCount) next.push({ ...blankPlant });
      return next;
    });
  }, [plantCount, sameAsRegistered]);

  const setPlantField = (i: number, k: keyof Plant, v: string) =>
    setPlants(prev => prev.map((p, idx) => idx === i ? { ...p, [k]: v } : p));

  // The PAN lives inside the GSTIN, so the company can be found without asking.
  useEffect(() => {
    if (!pan) { setLookup(null); setLinkTo(null); return; }
    let dead = false;
    lookupCompany(gstin).then(r => { if (!dead) { setLookup(r); if (!r.found) setLinkTo(null); } });
    return () => { dead = true; };
  }, [pan, gstin]);

  useEffect(() => { if (gstState && !site.state) setSite(p => ({ ...p, state: gstState })); },
            [gstState, site.state]);

  const industryCats = useMemo(() => cats.filter(c => c.industry === industry), [cats, industry]);
  const pickedSubDetails = useMemo(
    () => industryCats.flatMap(c => c.subs).filter(s => pickedSubs.includes(s.id)),
    [industryCats, pickedSubs]);

  // Before an industry is chosen, show the ones common to every industry —
  // the GST certificate, PAN and cancelled cheque are needed whatever the
  // vendor does. "Every industry" is counted from the data, not a hardcoded
  // number, so adding a new industry (as Warehouse already did once) never
  // silently breaks this.
  const docs = useMemo(() => {
    const rules = docRules.filter(d => !LATER_DOC_CODES.includes(d.code));
    if (industry) return rules.filter(d => d.industry === industry);
    const industryCount = new Set(rules.map(d => d.industry)).size;
    const counts = new Map<string, number>();
    rules.forEach(d => counts.set(d.code, (counts.get(d.code) ?? 0) + 1));
    const seen = new Set<string>();
    return rules.filter(d => {
      if (counts.get(d.code) !== industryCount || seen.has(d.code)) return false;
      seen.add(d.code); return true;
    });
  }, [docRules, industry]);

  const showCtoEpr = industry === 'recycling' || industry === 'scrap_trading';
  // With a GST certificate attached, the entity type is read off it once it
  // uploads (lib/entityFromCertificate.ts) — the dropdown is only for vendors
  // without one. Same rule as the vendor-facing full onboarding form.
  const hasGstCert = !!files.gst;

  // Exactly three steps, same as /onboard/full. Old steps map onto them as:
  //   company  = KYB (identity) + service category + serviceable geography
  //              + contacts (+ authorised signatory) + commercials
  //   facility = address (+ plants) + operational capacity or fleet + CTO/EPR
  //   payments = banking + cancelled cheque and remaining documents + review
  const steps = [
    { id: 'company', label: 'Company & KYB' },
    { id: 'facility', label: 'Facility' },
    { id: 'payments', label: 'Payments' },
  ] as const;

  const current = steps[Math.min(step, steps.length - 1)];

  const renderDocCard = (code: string) => {
    const d = docs.find(x => x.code === code);
    if (!d) return null;
    const chosen = files[d.code];
    return (
      <div key={d.code} className="card p-4 mb-3"
           style={chosen ? { borderColor: 'var(--p400)', background: 'var(--p50)' } : undefined}>
        <div className="flex justify-between items-start gap-3 mb-3 flex-wrap">
          <div>
            <div className="text-[13.5px] font-bold" style={{ color: 'var(--head)' }}>{d.label}</div>
            <div className="text-[12px]" style={{ color: 'var(--faint)' }}>
              {d.applies_to}
              {d.expiry_tracked && ' · expiry tracked'}
              {d.uploaded_by_party === 'fitsol' && ' · issued by Fitsol, usually added later'}
            </div>
          </div>
          <span className={`chip ${d.level === 'required' ? 'c-r' : d.level === 'conditional' ? 'c-a' : 'c-n'}`}>
            {d.level.toUpperCase()}
          </span>
        </div>

        <div className="grid md:grid-cols-3 gap-4">
          <div className={d.expiry_tracked ? '' : 'md:col-span-2'}>
            <label className="lab" htmlFor={`wf_${d.code}`}>File</label>
            <input id={`wf_${d.code}`} type="file"
                   accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/*"
                   onChange={e => {
                     const f = e.target.files?.[0];
                     if (f) {
                       const err = fileValidationError(f, MAX_FILE_BYTES_DIRECT);
                       setFileErrors(p => ({ ...p, [d.code]: err ?? '' }));
                       if (err) { e.target.value = ''; return; }
                     } else {
                       setFileErrors(p => ({ ...p, [d.code]: '' }));
                     }
                     setFiles(p => {
                       const n = { ...p };
                       if (f) n[d.code] = { file: f, number: p[d.code]?.number ?? '', validUntil: p[d.code]?.validUntil ?? '' };
                       else delete n[d.code];
                       return n;
                     });
                   }} />
            {fileErrors[d.code] && <div className="err mt-1">{fileErrors[d.code]}</div>}
          </div>
          <div>
            <label className="lab" htmlFor={`wn_${d.code}`}>Document number</label>
            <input id={`wn_${d.code}`} maxLength={60} placeholder="As printed on it"
                   value={chosen?.number ?? ''}
                   onChange={e => setFiles(p => chosen ? { ...p, [d.code]: { ...chosen, number: e.target.value } } : p)} />
          </div>
          {d.expiry_tracked && (
            <div>
              <label className="lab" htmlFor={`wv_${d.code}`}>Valid until</label>
              <input id={`wv_${d.code}`} type="date"
                     value={chosen?.validUntil ?? ''}
                     onChange={e => setFiles(p => chosen ? { ...p, [d.code]: { ...chosen, validUntil: e.target.value } } : p)} />
            </div>
          )}
        </div>

        {chosen && (
          <div className="hint mt-2">
            {chosen.file.name} · {(chosen.file.size / 1024).toFixed(0)} KB, ready to upload
          </div>
        )}
      </div>
    );
  };

  /* ---------- Problems, gathered but never blocking ----------
     You can move around freely and fill things in any order. Everything is
     checked once, at the end, and each problem says which step it is on. */
  const problems = (): { step: number; text: string }[] => {
    const at = (id: (typeof steps)[number]['id']) => steps.findIndex(s => s.id === id);
    const out: { step: number; text: string }[] = [];

    // ---- Company & KYB ----
    if (!pan) out.push({ step: at('company'), text: 'Enter a valid GSTIN.' });
    if (customIndustryMode) {
      if (!customIndustryText.trim()) out.push({ step: at('company'), text: 'Type the new industry name.' });
    } else if (!industry) out.push({ step: at('company'), text: 'Choose an industry type.' });
    if (!linked && !company.legal_name)
      out.push({ step: at('company'), text: 'Legal name is required.' });
    if (!linked && !hasGstCert && ENTITY_NEEDS_CIN.includes(String(company.entity ?? ''))
        && !String(company.cin ?? '').trim())
      out.push({ step: at('company'), text: 'A CIN / LLPIN is required for Private Limited, Public Limited and LLP.' });
    if (!linked && company.is_msme === true && (!company.msme_category || !company.udyam_number))
      out.push({ step: at('company'), text: 'An MSME needs an enterprise category and a Udyam number.' });

    for (const id of pickedCats) {
      const c = industryCats.find(x => x.id === id);
      if (c && c.subs.length && !c.subs.some(x => pickedSubs.includes(x.id)))
        out.push({ step: at('company'),
                   text: `${c.label}: pick at least one sub-category, or remove the category.` });
    }

    if (site.geo_outside_india !== true && geo.length === 0)
      out.push({ step: at('company'), text: 'Pick at least one serviceable state, or mark this site as serving locations outside India.' });

    if (!contacts[0].name.trim())
      out.push({ step: at('company'), text: 'The primary contact needs a name.' });
    if (!contacts[0].mobile.trim())
      out.push({ step: at('company'), text: 'The primary contact needs a mobile number.' });
    else if (!RX.mobile.test(contacts[0].mobile))
      out.push({ step: at('company'), text: 'Primary contact: mobile must be ten digits starting 6 to 9.' });
    if (!contacts[1].name.trim())
      out.push({ step: at('company'), text: 'The secondary contact needs a name.' });
    if (!contacts[1].mobile.trim())
      out.push({ step: at('company'), text: 'The secondary contact needs a mobile number.' });
    else if (!RX.mobile.test(contacts[1].mobile))
      out.push({ step: at('company'), text: 'Secondary contact: mobile must be ten digits starting 6 to 9.' });
    if (!linked && !signatorySameAsPoc && !String(company.authorised_signatory ?? '').trim())
      out.push({ step: at('company'), text: 'Name the authorised signatory, or tick that it is the point of contact.' });

    // ---- Facility ----
    if (!site.address_line1) out.push({ step: at('facility'), text: 'Address is required.' });
    if (!site.city) out.push({ step: at('facility'), text: 'City is required.' });
    if (!site.state) out.push({ step: at('facility'), text: 'State is required.' });
    if (!RX.pincode.test(String(site.pincode ?? '')))
      out.push({ step: at('facility'), text: 'Pincode must be six digits and cannot start with zero.' });

    // ---- Payments ----
    const ifsc = String(company.ifsc ?? '');
    if (!linked && ifsc && !RX.ifsc.test(ifsc.toUpperCase()))
      out.push({ step: at('payments'), text: 'IFSC must be eleven characters, like HDFC0000432.' });

    return out;
  };

  const [issues, setIssues] = useState<{ step: number; text: string }[]>([]);

  /* Moving backward, or to a step already reached, is always free. Moving
     forward is gated: the step you are leaving must have nothing mandatory
     still blank, so "Continue" (or jumping ahead in the side list) only
     reveals the next section once this one is actually done. */
  const go = (i: number, force = false) => {
    if (!force && i > step) {
      const here = problems().filter(p => p.step === step);
      if (here.length) {
        setIssues(here);
        setError(`${here.length} thing${here.length === 1 ? '' : 's'} to fix on this step before continuing.`);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
    }
    setIssues([]); setError(''); setStep(Math.max(0, Math.min(i, steps.length - 1)));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const next = () => go(step + 1);
  const back = () => go(step - 1);
  /* The one deliberate escape hatch: jump to the last step (Payments, where
     the review and Create button live) without clearing every step in
     order first. It does not skip filling anything in — submit() still
     runs the same full check. */
  const skipToReview = () => go(steps.length - 1, true);

  const submit = async () => {
    const found = problems();
    if (found.length) {
      setIssues(found);
      setError(`${found.length} thing${found.length === 1 ? '' : 's'} still to fix before this can be created.`);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setIssues([]);
    setBusy(true); setError('');
    // A typed, not-yet-formal industry never goes into the industry column —
    // that would crash against the fixed picklist. It goes into Services
    // instead, which the vendor list and dashboard already fall back to
    // (shown as its own chip, counted under "Others").
    const sitePayload = {
      ...site,
      ...(customIndustryMode ? { industry: null, services_text: customIndustryText.trim() } : {}),
      plants: sameAsRegistered ? [] : plants,
    };
    // Agreements (NDA) and proprietor details are not collected at onboarding.
    const {
      nda_status: _nda, nda_signed_date: _ndaDate,
      proprietor_pan: _pp, proprietor_aadhaar_last4: _pa, proprietor_same_as_poc: _ps,
      entity: _entity, cin: _cin, ...companyRest
    } = company;
    const companyOut: Vals = {
      ...companyRest,
      authorised_signatory: signatorySameAsPoc
        ? contacts[0].name.trim() : String(company.authorised_signatory ?? '').trim(),
      // Entity (and CIN with it) only when there is no GST certificate to read it from.
      ...(!hasGstCert && company.entity ? { entity: company.entity, cin: company.cin ?? null } : {}),
    };
    const res = await createVendor({
      linkCompanyId: linkTo,
      company: linked ? {} : companyOut,
      site: sitePayload, operations: ops, certificates: showCtoEpr ? certs : {},
      contacts: contacts.map((c, i) => ({ ...c, rank: i + 1 })),
      geography: geo, categories: pickedCats, subcategories: pickedSubs,
    });
    if (res.error) { setBusy(false); setError(res.error); return; }

    // The vendor exists now, so the held files finally have somewhere to go.
    const entries = Object.entries(files);
    const extras = extraFiles.filter((x): x is { id: string; label: string; file: File } => x.id !== 'draft' && !!x.file);
    const total = entries.length + extras.length;
    const failed: string[] = [];
    let done = 0;
    for (const [code, f] of entries) {
      done++;
      setUploading(`Uploading ${f.file.name} (${done} of ${total})…`);
      const up = await uploadStaffDocument({
        siteId: res.siteId!, docType: code, file: f.file,
        docNumber: f.number, validUntil: f.validUntil,
      });
      if (up.error) failed.push(`${code}: ${up.error}`);
    }
    // Free-form extras all share doc_type 'other' — none of them supersede
    // each other (sql/15_other_document_type.sql) — with the typed label
    // carried in doc_number, same column every other document uses for it.
    for (const x of extras) {
      done++;
      setUploading(`Uploading ${x.file.name} (${done} of ${total})…`);
      const up = await uploadStaffDocument({
        siteId: res.siteId!, docType: 'other', file: x.file, docNumber: x.label,
      });
      if (up.error) failed.push(`${x.label}: ${up.error}`);
    }
    setUploading('');
    setBusy(false);

    if (failed.length) {
      setError('The vendor was created, but some documents did not upload: '
        + failed.join(' · ') + '. Add them from the record.');
      setTimeout(() => router.push(`/vendors/${res.siteId}`), 4000);
      return;
    }
    router.push(`/vendors/${res.siteId}`);
  };

  /* ---------- registration step fields ---------- */
  const industryOptions = sec('site').fields.find(f => f.key === 'industry')!.options;
  const regFields: Field[] = [
    { key: 'gstin', label: 'GSTIN', type: 'text', required: true, max: 15,
      placeholder: '08AYEPP3943P1ZK',
      hint: 'The PAN sits inside it, which is how the company is recognised.' },
    { key: 'site_name', label: 'Site name', type: 'text', max: 120, half: true,
      placeholder: 'Khushkhera Unit' },
  ];

  const toggleRegion = (code: string, sts: string[]) => {
    if (openRegions.includes(code)) {
      setOpenRegions(p => p.filter(r => r !== code));
      setGeo(p => p.filter(s => !sts.includes(s)));
    } else {
      setOpenRegions(p => [...p, code]);
      setGeo(p => [...new Set([...p, ...sts])]);
    }
  };

  const categoryPicker = (
    industryCats.length ? (
      <>
        <div className="flex gap-2 flex-wrap mb-4">
          {industryCats.map(c => (
            <button key={c.id} type="button"
                    className={`chip ${pickedCats.includes(c.id) ? 'c-g' : 'c-n'}`}
                    style={{ padding: '7px 14px', fontSize: 13, cursor: 'pointer' }}
                    onClick={() => {
                      if (pickedCats.includes(c.id)) {
                        setPickedCats(p => p.filter(x => x !== c.id));
                        setPickedSubs(p => p.filter(sub => !c.subs.some(x => x.id === sub)));
                      } else setPickedCats(p => [...p, c.id]);
                    }}>{c.label}</button>
          ))}
        </div>
        {pickedCats.map(id => {
          const c = industryCats.find(x => x.id === id);
          if (!c || !c.subs.length) return null;
          const n = c.subs.filter(x => pickedSubs.includes(x.id)).length;
          return (
            <div key={id} className="card p-4 mb-3" style={{ background: 'var(--surface-2)' }}>
              <div className="flex justify-between items-center gap-3 mb-3 flex-wrap">
                <span className="text-[13px] font-bold" style={{ color: 'var(--head)' }}>{c.label}</span>
                <span className={`chip ${n ? 'c-g' : 'c-r'}`}>{n}/{c.subs.length}</span>
              </div>
              <div className="flex gap-2 flex-wrap">
                {c.subs.map(sub => (
                  <button key={sub.id} type="button"
                          className={`chip ${pickedSubs.includes(sub.id) ? 'c-g' : 'c-n'}`}
                          style={{ padding: '6px 12px', fontSize: 12.5, cursor: 'pointer' }}
                          onClick={() => setPickedSubs(p =>
                            p.includes(sub.id) ? p.filter(x => x !== sub.id) : [...p, sub.id])}>
                    {sub.label}
                  </button>
                ))}
              </div>
              {!n && <div className="err mt-2">Pick at least one, or remove the category.</div>}
            </div>
          );
        })}
        {pickedCats.some(id => {
          const c = industryCats.find(x => x.id === id);
          return c && !c.subs.length;
        }) && (
          <div className="hint">
            Categories with no sub-categories are complete on their own — those lists
            have not been supplied yet.
          </div>
        )}
      </>
    ) : (
      <div className="note a">
        No categories are set up for this industry yet. Run <b>03_reference_data.sql</b>
        in Supabase, then reload this page.
      </div>
    )
  );

  return (
    <>
      <Link href="/vendors" className="text-[13px] font-semibold"
            style={{ color: 'var(--faint)' }}>← All vendors</Link>
      <h1 className="text-[26px] font-bold mt-2 mb-1">Add a vendor</h1>
      <p className="text-[13.5px] mb-6" style={{ color: 'var(--faint)' }}>
        One record per site. Step {step + 1} of {steps.length}.
      </p>

      <div className="grid lg:grid-cols-[230px_1fr] gap-6 items-start">
        <aside className="card p-2 lg:sticky lg:top-24">
          {steps.map((s, i) => (
            <button key={s.id} type="button"
                    onClick={() => go(i)}
                    className="w-full text-left flex gap-3 items-center px-3 py-2 rounded-lg"
                    style={i === step
                      ? { background: 'var(--p50)', color: 'var(--p700)', fontWeight: 700 }
                      : { color: 'var(--head)', cursor: 'pointer' }}>
              <span className="grid place-items-center rounded-full text-[11px] font-bold shrink-0"
                    style={{ width: 21, height: 21,
                             background: i === step ? 'var(--p500)' : 'var(--surface-2)',
                             color: i === step ? '#fff' : 'var(--faint)',
                             border: '1px solid ' + (i === step ? 'var(--p500)' : 'var(--line-2)') }}>
                {i + 1}
              </span>
              <span className="text-[13px]">{s.label}</span>
            </button>
          ))}
        </aside>

        <main className="card p-6">
          <h2 className="text-[17px] font-bold mb-1">{current.label}</h2>
          {error && <div className="note r my-4">{error}</div>}
          {issues.length > 0 && (
            <div className="note a mb-4">
              <b>Still to fix:</b>
              <ul className="mt-2 ml-4 list-disc">
                {issues.map((p, i) => (
                  <li key={i} className="mb-1">
                    {p.text}{' '}
                    <button type="button" onClick={() => go(p.step)}
                            style={{ color: 'var(--p600)', fontWeight: 600,
                                     textDecoration: 'underline' }}>
                      go to {steps[p.step]?.label}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {current.id === 'company' && (
            <>
              <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)' }}>
                Company details
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                Start with the GSTIN. The PAN sits inside it, which is how the company
                is recognised, and the industry decides what the Facility step asks for.
              </p>

              <FieldGrid fields={regFields} values={site}
                         onChange={(k, v) => setSite(p => ({ ...p, [k]: k === 'gstin'
                           ? String(v).toUpperCase() : v }))} />
              {gstinBad && <div className="err">Fifteen characters: two-digit state code, ten-character PAN, then three more.</div>}

              <div className="mt-4">
                <label className="lab" htmlFor="industry_select">
                  Industry type <span className="req">*</span>
                </label>
                {!customIndustryMode ? (
                  <>
                    <select id="industry_select" value={String(site.industry ?? '')}
                            onChange={e => setSite(p => ({ ...p, industry: e.target.value }))}>
                      <option value="">Select…</option>
                      {industryOptions!.map(([val, lab]) => <option key={val} value={val}>{lab}</option>)}
                    </select>
                    <button type="button" className="text-[12.5px] font-semibold mt-2"
                            style={{ color: 'var(--p600)' }}
                            onClick={() => { setCustomIndustryMode(true); setSite(p => ({ ...p, industry: '' })); }}>
                      + Add a new industry type
                    </button>
                  </>
                ) : (
                  <>
                    <input id="industry_select" value={customIndustryText} maxLength={60}
                           placeholder="e.g. Cold Storage"
                           onChange={e => setCustomIndustryText(e.target.value)} />
                    <div className="hint mt-1">
                      Not yet a formal category — this vendor shows under &ldquo;Others&rdquo;
                      on the dashboard until it is added properly.
                    </div>
                    <button type="button" className="text-[12.5px] font-semibold mt-2"
                            style={{ color: 'var(--faint)' }}
                            onClick={() => { setCustomIndustryMode(false); setCustomIndustryText(''); }}>
                      Use the existing list instead
                    </button>
                  </>
                )}
              </div>
              {pan && !gstinBad && (
                <div className="hint">PAN <b>{pan}</b>{gstState && <> · {gstState}</>}</div>
              )}

              {parent && (
                <div className="note a mt-4">
                  <b>{parent.legal_name}</b> ({parent.company_code}) is already on record
                  under this PAN, with {parent.site_count} site{parent.site_count === 1 ? '' : 's'}.
                  <div className="flex gap-2 mt-3 flex-wrap">
                    <button type="button" className={`btn ${linked ? 'btn-p' : 'btn-o'}`}
                            onClick={() => setLinkTo(parent.id)}>
                      {linked ? '✓ Linking as another site' : 'Link as another site'}
                    </button>
                    <button type="button" className={`btn ${!linked ? 'btn-p' : 'btn-o'}`}
                            onClick={() => setLinkTo(null)}>
                      This is a different company
                    </button>
                  </div>
                </div>
              )}

              {industry && (
                <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                  <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-1"
                       style={{ color: 'var(--p600)' }}>Service category</div>
                  <p className="text-[13px] mb-3" style={{ color: 'var(--faint)' }}>
                    What this site is registered or set up for. Where a category has
                    sub-categories, pick at least one.
                  </p>
                  {categoryPicker}
                  {!linked && (
                    <div className="mt-5">
                      <FieldGrid fields={sec('identity').fields.filter(f => f.key === 'manufactures_in_house')}
                                 values={company} onChange={(k, v) => setCompany(p => ({ ...p, [k]: v }))} />
                    </div>
                  )}
                </div>
              )}

              {linked ? (
                <div className="note mt-5">
                  <b>Company details come from {parent?.company_code}.</b> Identity
                  and banking already exist and are shared by every site.
                  Edit them on any of that company&apos;s records and all of them see it.
                </div>
              ) : (
                <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                  <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                       style={{ color: 'var(--p600)' }}>Company</div>
                  <FieldGrid
                    fields={sec('identity').fields.filter(f => !['pan', 'entity', 'cin', 'manufactures_in_house'].includes(f.key))}
                    values={company}
                    onChange={(k, v) => setCompany(p => ({ ...p, [k]: v }))} />
                  <div className="hint mt-3">PAN will be {pan ?? 'taken from the GSTIN'}.</div>

                  <div className="mt-5">
                    {renderDocCard('gst')}
                    {renderDocCard('pan')}
                    {company.is_msme === true && renderDocCard('udyam')}
                  </div>

                  <div className="mt-5">
                    {hasGstCert ? (
                      <div className="hint">
                        Entity type will be read from the GST certificate once it uploads — nothing to choose here.
                      </div>
                    ) : (
                      <div className="grid md:grid-cols-2 gap-4">
                        <div>
                          <label className="lab" htmlFor="entity">Entity type</label>
                          <select id="entity" value={String(company.entity ?? '')}
                                  onChange={e => setCompany(p => ({ ...p, entity: e.target.value }))}>
                            <option value="">Select…</option>
                            {ONBOARD_ENTITY_TYPES.map(([code, label]) => <option key={code} value={code}>{label}</option>)}
                          </select>
                          <div className="hint">Only asked when no GST certificate is attached above.</div>
                        </div>
                        <div>
                          <FieldGrid fields={sec('identity').fields.filter(f => f.key === 'cin')}
                                     values={company} onChange={(k, v) => setCompany(p => ({ ...p, [k]: v }))} />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
              <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                Serviceable geography
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                Pick a region and its states appear, all selected. Untick anything this
                site does not serve.
              </p>
              <div className="flex gap-2 flex-wrap mb-4">
                <button type="button"
                        className={`chip ${geo.length === STATES.length ? 'c-g tick' : 'c-n'}`}
                        style={{ padding: '7px 14px', fontSize: 13, cursor: 'pointer' }}
                        onClick={() => {
                          if (geo.length === STATES.length) { setGeo([]); setOpenRegions([]); }
                          else { setGeo([...STATES]); setOpenRegions(REGIONS.map(r => r[0])); }
                        }}>{geo.length === STATES.length && '✓ '}Pan India</button>
                {REGIONS.map(([code, label, sts]) => {
                  const on = openRegions.includes(code);
                  const n = sts.filter(s => geo.includes(s)).length;
                  const full = n === sts.length;
                  return (
                    <button key={code} type="button"
                            className={`chip ${on ? (full ? 'c-g tick' : 'c-a') : 'c-n'}`}
                            style={{ padding: '7px 14px', fontSize: 13, cursor: 'pointer' }}
                            onClick={() => toggleRegion(code, sts)}>
                      {on && full && '✓ '}{label}{on && ` · ${n}/${sts.length}`}
                    </button>
                  );
                })}
                <button type="button"
                        className={`chip ${site.geo_outside_india === true ? 'c-g tick' : 'c-n'}`}
                        style={{ padding: '7px 14px', fontSize: 13, cursor: 'pointer' }}
                        onClick={() => setSite(p => ({ ...p,
                          geo_outside_india: p.geo_outside_india === true ? false : true }))}>
                  {site.geo_outside_india === true && '✓ '}Outside India
                </button>
              </div>
              {openRegions.map(code => {
                const r = REGIONS.find(x => x[0] === code);
                if (!r) return null;
                return (
                  <div key={code} className="card p-4 mb-3" style={{ background: 'var(--surface-2)' }}>
                    <div className="text-[13px] font-bold mb-3" style={{ color: 'var(--head)' }}>{r[1]}</div>
                    <div className="flex gap-2 flex-wrap">
                      {r[2].map(s => {
                        const picked = geo.includes(s);
                        return (
                          <button key={s} type="button"
                                  className={`chip ${picked ? 'c-g tick' : 'c-n'}`}
                                  style={{ padding: '6px 12px', fontSize: 12.5, cursor: 'pointer' }}
                                  onClick={() => setGeo(p =>
                                    p.includes(s) ? p.filter(x => x !== s) : [...p, s])}>
                            {picked && '✓ '}{s}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              <div className="hint">{geo.length} of {STATES.length} states selected.</div>
              <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                Contacts
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                Two are required.
              </p>
              {['Primary contact', 'Secondary contact', 'Other contact']
                .slice(0, showThirdContact ? 3 : 2)
                .map((title, i) => (
                <div key={i} className={i > 0 ? 'mt-6 pt-5 border-t' : ''}
                     style={i > 0 ? { borderColor: 'var(--line)' } : undefined}>
                  <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                       style={{ color: 'var(--p600)' }}>
                    {title} {i < 2 && <span className="req">*</span>}
                  </div>
                  <div className="grid md:grid-cols-4 gap-4">
                    {(['name', 'designation', 'mobile', 'email'] as const).map(k => (
                      <div key={k}>
                        <label className="lab" htmlFor={`c${i}_${k}`}>
                          {k === 'name' ? 'Name' : k === 'designation' ? 'Designation'
                           : k === 'mobile' ? 'Mobile' : 'Email'}
                          {i < 2 && (k === 'name' || k === 'mobile') && <span className="req"> *</span>}
                        </label>
                        <input id={`c${i}_${k}`} value={contacts[i][k]}
                               maxLength={k === 'mobile' ? 10 : k === 'email' ? 255 : 100}
                               onChange={e => setContacts(p => {
                                 const n = [...p]; n[i] = { ...n[i], [k]: e.target.value }; return n;
                               })} />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {!showThirdContact && (
                <button type="button" className="btn btn-o mt-5"
                        onClick={() => setShowThirdContact(true)}>
                  + Add another contact
                </button>
              )}
              {!linked && (
                <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                  <div className="text-[12px] font-bold mb-3" style={{ color: 'var(--head)' }}>Authorised signatory</div>
                  <label className="flex items-start gap-2 text-[13px] mb-3" style={{ cursor: 'pointer' }}>
                    <input type="checkbox" checked={signatorySameAsPoc}
                           onChange={e => setSignatorySameAsPoc(e.target.checked)}
                           style={{ width: 'auto', marginTop: 2 }} />
                    Authorised signatory is the same as the point of contact
                  </label>
                  {signatorySameAsPoc ? (
                    <div className="hint">
                      {contacts[0].name.trim()
                        ? `${contacts[0].name.trim()} (primary contact) will be recorded as the authorised signatory.`
                        : 'The primary contact above will be recorded as the authorised signatory.'}
                    </div>
                  ) : (
                    <div className="grid md:grid-cols-2 gap-4">
                      <div>
                        <label className="lab" htmlFor="authorised_signatory">
                          Authorised signatory&apos;s name <span className="req">*</span>
                        </label>
                        <input id="authorised_signatory" maxLength={100}
                               value={String(company.authorised_signatory ?? '')}
                               onChange={e => setCompany(p => ({ ...p, authorised_signatory: e.target.value }))} />
                      </div>
                    </div>
                  )}
                </div>
              )}
              <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                Commercials
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                {sec('commercial').blurb}
              </p>
              <FieldGrid fields={sec('commercial').fields} values={company}
                         onChange={(k, v) => setCompany(p => ({ ...p, [k]: v }))} />
            </>
          )}

          {current.id === 'facility' && (
            <>
              <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)' }}>
                Facility
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                Where this plant is. A second plant becomes a second linked record.
              </p>
              <FieldGrid
                fields={sec('site').fields.filter(f =>
                  !['gstin', 'industry', 'geo_outside_india'].includes(f.key))}
                values={site} onChange={(k, v) => setSite(p => ({ ...p, [k]: v }))} />
              {gstState && site.state && gstState !== site.state && (
                <div className="err">The GSTIN says {gstState}. These should match.</div>
              )}

              {!sameAsRegistered && (
                <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                  <PlantBlocks plants={plants} onChange={setPlantField} />
                </div>
              )}
              {industry && (
                <>
                  <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                       style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                    {opsSec === 'fleet' ? 'Fleet' : 'Operational capacity'}
                  </div>
                  <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                    {sec(opsSec).blurb}
                  </p>
                  <FieldGrid fields={sec(opsSec).fields} values={ops}
                             onChange={(k, v) => setOps(p => ({ ...p, [k]: v }))} />
                  {opsSec === 'operations' && pickedSubDetails.length > 0 && (
                    <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                      <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-1" style={{ color: 'var(--p600)' }}>
                        Minimum order quantity, per product
                      </div>
                      <p className="text-[13px] mb-3" style={{ color: 'var(--faint)' }}>
                        One MOQ for each product picked under Service category.
                      </p>
                      <div className="grid md:grid-cols-2 gap-4">
                        {pickedSubDetails.map(s => (
                          <div key={s.id}>
                            <label className="lab" htmlFor={`moq_${s.id}`}>{s.label}</label>
                            <input id={`moq_${s.id}`} type="number"
                                   value={(ops.moq_by_subcategory as Record<string, string> | undefined)?.[s.id] ?? ''}
                                   onChange={e => setOps(p => {
                                     const next = { ...((p.moq_by_subcategory as Record<string, string>) ?? {}) };
                                     if (e.target.value === '') delete next[s.id]; else next[s.id] = e.target.value;
                                     const { moq_by_subcategory: _drop, ...rest } = p;
                                     return Object.keys(next).length ? { ...rest, moq_by_subcategory: next } : rest;
                                   })} />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
              {showCtoEpr && (
                <>
                  <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                       style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                    Consent to Operate &amp; EPR
                  </div>
                  <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                    {sec('cto').blurb} Everything here is optional now and can be
                    filled in when the certificate arrives.
                  </p>
                  <FieldGrid fields={sec('cto').fields} values={certs}
                             onChange={(k, v) => setCerts(p => ({ ...p, [k]: v }))} />
                  {renderDocCard('cto')}
                  <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--line)' }}>
                    <div className="text-[12px] font-bold mb-3" style={{ color: 'var(--head)' }}>EPR registration</div>
                    <p className="text-[13px] mb-3" style={{ color: 'var(--faint)' }}>{sec('epr').blurb}</p>
                    <FieldGrid fields={sec('epr').fields} values={certs}
                               onChange={(k, v) => setCerts(p => ({ ...p, [k]: v }))} />
                    {renderDocCard('epr')}
                  </div>
                </>
              )}
            </>
          )}

          {current.id === 'payments' && (
            <>
              <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)' }}>
                Bank and payment details
              </div>
              {linked ? (
                <div className="note">
                  <b>Skipped.</b> Bank details belong to the company, and this site is
                  linked to {parent?.company_code}, which already has them.
                </div>
              ) : (
                <>
                  <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                    {sec('banking').blurb}
                  </p>
                  <FieldGrid fields={sec('banking').fields} values={company}
                             onChange={(k, v) => setCompany(p => ({ ...p, [k]: v }))} />
                  <div className="mt-5">{renderDocCard('cheque')}</div>
                </>
              )}
              <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                Documents
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                Most documents were already asked for where they belong —
                here is where things stand, plus anything extra. Nothing here blocks
                creating the vendor. PDF, JPG or PNG, up to 10 MB each.
              </p>

              {docs.filter(d => CONTEXTUAL_DOC_CODES.includes(d.code)).length > 0 && (
                <div className="card p-4 mb-4" style={{ background: 'var(--surface-2)' }}>
                  <div className="text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                       style={{ color: 'var(--faint)' }}>Already asked for, elsewhere in this form</div>
                  <div className="grid gap-2">
                    {docs.filter(d => CONTEXTUAL_DOC_CODES.includes(d.code)).map(d => {
                      const ready = !!files[d.code];
                      const stepId = d.code === 'cheque' ? 'payments'
                        : d.code === 'cto' || d.code === 'epr' ? 'facility' : 'company';
                      return (
                        <div key={d.code} className="flex items-center justify-between gap-3">
                          <span className="text-[13px]" style={{ color: 'var(--head)' }}>
                            {ready ? '✓ ' : '○ '}{d.label}
                          </span>
                          <button type="button" className="text-[12.5px] font-semibold"
                                  style={{ color: 'var(--p600)' }}
                                  onClick={() => go(steps.findIndex(s => s.id === stepId), true)}>
                            {ready ? 'View' : 'Go add it'}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {docs.filter(d => !CONTEXTUAL_DOC_CODES.includes(d.code)).map(d => renderDocCard(d.code))}

              <div className="card p-4 mb-3">
                <div className="flex justify-between items-center gap-3 flex-wrap">
                  <div>
                    <div className="text-[13.5px] font-bold" style={{ color: 'var(--head)' }}>
                      Anything else
                    </div>
                    <div className="text-[12px]" style={{ color: 'var(--faint)' }}>
                      ISO certificates, a rate card — whatever else is worth attaching.
                    </div>
                  </div>
                  {!addingExtra && (
                    <button type="button" className="btn btn-o" onClick={() => setAddingExtra(true)}>
                      + Add more documents
                    </button>
                  )}
                </div>

                {extraFiles.map(x => (
                  <div key={x.id} className="flex items-center justify-between gap-3 mt-3 pt-3 border-t"
                       style={{ borderColor: 'var(--line)' }}>
                    <span className="text-[13px]" style={{ color: 'var(--head)' }}>
                      {x.label}{x.file && <span style={{ color: 'var(--faint)' }}> · {x.file.name}</span>}
                    </span>
                    <button type="button" className="text-[12.5px] font-semibold" style={{ color: 'var(--err)' }}
                            onClick={() => setExtraFiles(p => p.filter(e => e.id !== x.id))}>
                      Remove
                    </button>
                  </div>
                ))}

                {addingExtra && (
                  <div className="grid md:grid-cols-3 gap-4 mt-4 pt-4 border-t" style={{ borderColor: 'var(--line)' }}>
                    <div className="md:col-span-2">
                      <label className="lab" htmlFor="extra_label">What document is this?</label>
                      <input id="extra_label" placeholder="e.g. ISO 14001 certificate"
                             value={extraFiles.find(x => x.id === 'draft')?.label ?? ''}
                             onChange={e => setExtraFiles(p => {
                               const rest = p.filter(x => x.id !== 'draft');
                               return [...rest, { id: 'draft', label: e.target.value, file: p.find(x => x.id === 'draft')?.file ?? null }];
                             })} />
                    </div>
                    <div>
                      <label className="lab" htmlFor="extra_file">File</label>
                      <input id="extra_file" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/*"
                             onChange={e => {
                               const f = e.target.files?.[0] ?? null;
                               if (f) {
                                 const err = fileValidationError(f, MAX_FILE_BYTES_DIRECT);
                                 setFileErrors(p => ({ ...p, extra: err ?? '' }));
                                 if (err) { e.target.value = ''; return; }
                               } else {
                                 setFileErrors(p => ({ ...p, extra: '' }));
                               }
                               setExtraFiles(p => {
                                 const rest = p.filter(x => x.id !== 'draft');
                                 return [...rest, { id: 'draft', label: p.find(x => x.id === 'draft')?.label ?? '', file: f }];
                               });
                             }} />
                      {fileErrors.extra && <div className="err mt-1">{fileErrors.extra}</div>}
                    </div>
                    <div className="md:col-span-3 flex gap-3">
                      <button type="button" className="btn btn-p"
                              disabled={!extraFiles.find(x => x.id === 'draft')?.label.trim() || !extraFiles.find(x => x.id === 'draft')?.file}
                              onClick={() => {
                                const draft = extraFiles.find(x => x.id === 'draft');
                                if (!draft?.label.trim() || !draft.file) return;
                                setExtraFiles(p => [...p.filter(x => x.id !== 'draft'),
                                  { id: `extra_${Date.now()}`, label: draft.label.trim(), file: draft.file }]);
                                setAddingExtra(false);
                              }}>
                        Add
                      </button>
                      <button type="button" className="btn btn-o"
                              onClick={() => { setExtraFiles(p => p.filter(x => x.id !== 'draft')); setAddingExtra(false); }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {!docs.length && (
                <div className="note a">
                  No document rules are set up. Run <b>03_reference_data.sql</b> in Supabase.
                </div>
              )}
              <div className="mt-8 pt-6 border-t text-[11px] font-bold uppercase tracking-[.07em] mb-3"
                   style={{ color: 'var(--p600)', borderColor: 'var(--line)' }}>
                Review and create
              </div>
              <p className="text-[13.5px] mb-4" style={{ color: 'var(--faint)' }}>
                A last look before this is written to the database.
              </p>
              <div className="grid md:grid-cols-2 gap-4">
                {[
                  ['Company', linked ? `${parent?.legal_name} (linked)` : String(company.legal_name ?? '—')],
                  ['GSTIN', gstin || '—'],
                  ['PAN', pan ?? '—'],
                  ['Entity type', linked ? 'From the linked company'
                    : hasGstCert ? 'Read from the GST certificate'
                    : (ONBOARD_ENTITY_TYPES.find(([c]) => c === company.entity)?.[1] ?? '—')],
                  ['Industry', customIndustryMode
                    ? (customIndustryText.trim() ? `${customIndustryText.trim()} (new, shows under Others)` : '—')
                    : String(site.industry ?? '—')],
                  ['Address', [site.address_line1, site.city, site.state, site.pincode]
                    .filter(Boolean).join(', ') || '—'],
                  ['Authorised signatory', linked ? 'From the linked company'
                    : (signatorySameAsPoc ? contacts[0].name.trim() : String(company.authorised_signatory ?? '').trim()) || '—'],
                  ['Contacts', contacts.filter(c => c.name.trim()).map(c => c.name).join(', ') || '—'],
                  ['Serviceable states', geo.length ? `${geo.length} selected` : '—'],
                  ['Service categories', pickedCats.length
                    ? industryCats.filter(c => pickedCats.includes(c.id)).map(c => c.label).join(', ')
                    : '—'],
                  ['Documents ready', (Object.keys(files).length + extraFiles.filter(x => x.id !== 'draft').length) > 0
                    ? `${Object.keys(files).length + extraFiles.filter(x => x.id !== 'draft').length} file${(Object.keys(files).length + extraFiles.filter(x => x.id !== 'draft').length) === 1 ? '' : 's'}`
                    : 'None yet'],
                ].map(([k, v]) => (
                  <div key={k}>
                    <div className="text-[10.5px] font-bold uppercase tracking-[.07em]"
                         style={{ color: 'var(--faint)' }}>{k}</div>
                    <div className="text-[13.5px] font-medium" style={{ color: 'var(--head)' }}>{v}</div>
                  </div>
                ))}
              </div>
              <div className="note mt-5">
                Anything left blank can be filled in on the record afterwards. Nothing
                here is a one-time chance.
              </div>
            </>
          )}

          <div className="flex justify-between gap-3 mt-6 pt-5 border-t flex-wrap"
               style={{ borderColor: 'var(--line)' }}>
            <button type="button" className="btn btn-o" onClick={back}
                    disabled={step === 0} style={step === 0 ? { opacity: .4 } : undefined}>
              Back
            </button>
            <div className="flex gap-3 flex-wrap">
              {current.id !== 'payments' && (
                <button type="button" className="btn btn-o" onClick={skipToReview}>
                  Skip to review
                </button>
              )}
              {current.id === 'payments' ? (
                <button type="button" className="btn btn-p" onClick={submit} disabled={busy}>
                  {(busy || uploading) && <span className="spinner" aria-hidden="true" />}
                  {uploading || (busy ? 'Creating…' : 'Create vendor')}
                </button>
              ) : (
                <button type="button" className="btn btn-p" onClick={next}>Continue</button>
              )}
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
