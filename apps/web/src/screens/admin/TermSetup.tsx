import { useEffect, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { LEVELS, SCHOOL_LEVEL_OPTIONS, accentFor, fetchTermSetup, gradingSchemeFor, levelsForTenant, parseSchoolLevel, saveSchoolAccent, saveSchoolDetails, saveSchoolLevel, saveSchoolLogo, saveSchoolPaymentMethods, schoolAccents, setClassTeacher, setupCapabilities, startTerm, yearGroupsOf, yearLabel } from "@figbloom/shared";
import type { Profile, Tenant } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { AiSettings } from "../../components/AiSettings";
import { applyAccent } from "../../components/TenantTheme";
import { Button } from "../../components/ui/Button";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast, type ToastFn } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { useTenantSession } from "../../lib/sessionContext";
import { uploadTenantLogo } from "../../lib/uploads";
import { DataRetentionCard } from "./SchoolOperations";
import { AdmissionNumbersCard } from "./AdmissionNumbersCard";
import { ROLL_FORWARD_NOTE_API } from "./SetUpNextYearView";
import { TermsOfYearSection } from "./ArchiveRestoreSections";

const fmtDay = (d: string) => new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short" });

/**
 * A blank school to a working one. Shown as a checklist rather than a wizard
 * because setup happens over a fortnight, by several people, in no fixed order —
 * a modal wizard would lose that work.
 */
export function TermSetup() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  // What the backend can do (capabilities.ts). On the new API there are no payment methods, crest, AI settings or promotion here yet;
  // a class's teacher can be set (the "Assign class teachers" step) and the fee structure step counts the term's fee items.
  const caps = setupCapabilities();
  const [open, setOpen] = useState<string | null>(caps.changeClassTeacher ? "teachers" : "term");
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => fetchTermSetup(tenant.id), [tenant.id, reloadKey]);
  // A reloadKey refetch keeps what's already on screen; switching to a different school's
  // data must not show the previous one's meanwhile — skeleton for those only.
  const [loadedFor, setLoadedFor] = useState(tenant.id);
  if (!loading && loadedFor !== tenant.id) setLoadedFor(tenant.id);
  const pending = loading && (!data || loadedFor !== tenant.id);
  const reload = () => setReloadKey((k) => k + 1);

  const [termYear, setTermYear] = useState(new Date().getFullYear());
  const [termIndex, setTermIndex] = useState<1 | 2 | 3>(1);
  const [termStartsOn, setTermStartsOn] = useState("");
  const [termEndsOn, setTermEndsOn] = useState("");
  const [savingTerm, setSavingTerm] = useState(false);

  async function handleCreateTerm(e: FormEvent) {
    e.preventDefault();
    if (!termStartsOn || !termEndsOn) { toast("Give the term a start and end date.", "error"); return; }
    if (termEndsOn <= termStartsOn) { toast("The end date must be after the start date.", "error"); return; }
    setSavingTerm(true);
    try {
      // One database call: it switches the current term off and starts this one together, so a term the database refuses leaves the
      // school with the term it had (FIG-1427).
      await startTerm({ tenantId: tenant.id, year: termYear, index: termIndex, startsOn: termStartsOn, endsOn: termEndsOn });
      toast(`Term ${termIndex}, ${termYear} started.`);
      setTermStartsOn("");
      setTermEndsOn("");
      reload();
    } catch (err) {
      // A failed request's error is a plain object, not an Error, so its words are read from .message either way.
      const reason = (err as { message?: string } | null)?.message;
      toast(reason ? `Could not create the term: ${reason}` : "Could not create the term.", "error");
    } finally {
      setSavingTerm(false);
    }
  }

  const [schoolName, setSchoolName] = useState(tenant.name);
  const [schoolCounty, setSchoolCounty] = useState(tenant.county);
  const [schoolMoe, setSchoolMoe] = useState(tenant.moe_registration ?? "");
  const [savingDetails, setSavingDetails] = useState(false);

  // An org_admin can act inside more than one school without this component
  // unmounting (only the :slug param changes) — resync these fields to the
  // newly-acted-for school instead of holding onto whichever school's name
  // happened to be current when the form first mounted.
  useEffect(() => {
    setSchoolName(tenant.name);
    setSchoolCounty(tenant.county);
    setSchoolMoe(tenant.moe_registration ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant.id]);

  async function handleSaveDetails(e: FormEvent) {
    e.preventDefault();
    if (!schoolName.trim()) { toast("The school needs a name.", "error"); return; }
    setSavingDetails(true);
    try {
      await saveSchoolDetails(tenant.id, { name: schoolName, county: schoolCounty, moeRegistration: schoolMoe });
      toast("School details saved — this page picks it up immediately; the sidebar and other screens pick it up next time they load.");
    } catch (err) {
      toast(err instanceof Error ? `Could not save school details: ${err.message}` : "Could not save school details.", "error");
    } finally {
      setSavingDetails(false);
    }
  }

  // The school's type decides which levels the class and subject pickers offer. "" = not set yet (nothing saved, or this account cannot read it).
  const [schoolLevel, setSchoolLevel] = useState<Tenant["level"] | "">(tenant.level_known === false ? "" : tenant.level);
  const [savingLevel, setSavingLevel] = useState(false);
  useEffect(() => {
    setSchoolLevel(tenant.level_known === false ? "" : tenant.level);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant.id]);

  async function handleSaveLevel(e: FormEvent) {
    e.preventDefault();
    const level = parseSchoolLevel(schoolLevel);
    if (!level) { toast("Choose the school type first.", "error"); return; }
    setSavingLevel(true);
    try {
      await saveSchoolLevel(tenant.id, level);
    } catch (err) {
      toast(err instanceof Error ? `Could not save the school type: ${err.message}` : "Could not save the school type.", "error");
      setSavingLevel(false);
      return;
    }
    // The signed-in session holds the school as it was when the page opened, and the class and subject lists read it from there:
    // start over so every screen uses the new type. The button stays busy until the page goes.
    toast("School type saved. Reloading so every screen uses it…");
    window.setTimeout(() => window.location.reload(), 1200);
  }

  const [paybill, setPaybill] = useState(tenant.payment_paybill ?? "");
  // The account number that goes with the paybill: API build only (apps/api migration 181). It only goes beside a paybill, so the box is shut while there is none.
  const [paybillAccount, setPaybillAccount] = useState(tenant.payment_paybill_account ?? "");
  const [till, setTill] = useState(tenant.payment_till ?? "");
  const [bankDetails, setBankDetails] = useState(tenant.payment_bank_details ?? "");
  const [paymentNotes, setPaymentNotes] = useState(tenant.payment_notes ?? "");
  const [paymentSet, setPaymentSet] = useState(
    Boolean(tenant.payment_paybill || tenant.payment_till || tenant.payment_bank_details),
  );
  const [savingPayment, setSavingPayment] = useState(false);
  const [logoUrl, setLogoUrl] = useState(tenant.logo_url);
  const [accent, setAccent] = useState<string>(accentFor(tenant.accent).hex);
  const [savedAccent, setSavedAccent] = useState<string>(accentFor(tenant.accent).hex);

  useEffect(() => {
    setPaybill(tenant.payment_paybill ?? "");
    setPaybillAccount(tenant.payment_paybill_account ?? "");
    setTill(tenant.payment_till ?? "");
    setBankDetails(tenant.payment_bank_details ?? "");
    setPaymentNotes(tenant.payment_notes ?? "");
    setPaymentSet(Boolean(tenant.payment_paybill || tenant.payment_till || tenant.payment_bank_details));
    setLogoUrl(tenant.logo_url);
    setAccent(accentFor(tenant.accent).hex);
    setSavedAccent(accentFor(tenant.accent).hex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant.id]);

  async function handleSavePayment(e: FormEvent) {
    e.preventDefault();
    setSavingPayment(true);
    try {
      await saveSchoolPaymentMethods(tenant.id, { paybill, till, bankDetails, notes: paymentNotes, ...({ paybillAccount }) });
      setPaymentSet(Boolean(paybill.trim() || till.trim() || bankDetails.trim()));
      toast("Payment methods saved — parents will see these on the Fees screen.");
    } catch (err) {
      toast(err instanceof Error ? `Could not save payment methods: ${err.message}` : "Could not save payment methods.", "error");
    } finally {
      setSavingPayment(false);
    }
  }

  const [crestFile, setCrestFile] = useState<File | null>(null);
  const [savingCrest, setSavingCrest] = useState(false);

  async function handleSaveCrest(e: FormEvent) {
    e.preventDefault();
    if (!crestFile) return;
    setSavingCrest(true);
    try {
      const url = await uploadTenantLogo(tenant.id, crestFile);
      await saveSchoolLogo(tenant.id, url);
      // Cache-bust: the path is stable (logo.<ext>), so a browser that already fetched it
      // needs a new URL to notice the replacement.
      setLogoUrl(`${url}?v=${Date.now()}`);
      setCrestFile(null);
      toast("Crest updated. It appears here immediately; other screens pick it up next time they load.");
    } catch (err) {
      toast(err instanceof Error ? `Could not update the crest: ${err.message}` : "Could not update the crest.", "error");
    } finally {
      setSavingCrest(false);
    }
  }

  const [savingAccent, setSavingAccent] = useState(false);

  async function handleSaveAccent() {
    setSavingAccent(true);
    try {
      await saveSchoolAccent(tenant.id, accent);
      setSavedAccent(accent);
      applyAccent(accent);
      toast(`Accent set to ${accentFor(accent).name}. Everyone at the school sees it next time they load the app.`);
    } catch (err) {
      toast(err instanceof Error ? `Could not update the accent: ${err.message}` : "Could not update the accent.", "error");
    } finally {
      setSavingAccent(false);
    }
  }

  const unassigned = data ? data.classes.filter((c) => !c.class_teacher_id) : [];
  const assignedCount = data ? data.classes.length - unassigned.length : 0;
  // Youngest and oldest year group actually running — "PP1 to Grade 6",
  // "Form 1 to Form 4", "Grade 7 to Form 4" — never a bare form_level range,
  // which reads nonsensically once a school runs more than one level.
  const yearGroups = data ? yearGroupsOf(data.classes) : [];
  const yearSpan = yearGroups.length
    ? `${yearLabel(yearGroups[0]!.level, yearGroups[0]!.year)} to ${yearLabel(yearGroups[yearGroups.length - 1]!.level, yearGroups[yearGroups.length - 1]!.year)}`
    : null;
  // Which grading the school's classes actually use (gradingSchemes.ts).
  const schemes = new Set(yearGroups.map((g) => gradingSchemeFor(tenant.country, g.level)));
  const gradingNote = [schemes.has("cbc") && "CBC rubric (EE–BE)", schemes.has("kcse") && "12-point KCSE scale"].filter(Boolean).join(" and ");

  const allSteps = data
    ? [
        {
          id: "term", label: "Term dates", done: !!data.term,
          note: data.term
            ? `${data.term.name} runs ${fmtDay(data.term.starts_on)} to ${fmtDay(data.term.ends_on)} ${data.term.year}.`
            : "No current term has been set up yet.",
        },
        {
          id: "classes", label: "Classes and streams", done: data.classes.length > 0,
          note: yearSpan ? `${data.classes.length} classes, ${yearSpan}.` : "No classes yet.",
        },
        {
          id: "subjects", label: "Subjects and grading", done: data.subjectsCount > 0,
          note: `${data.subjectsCount} subjects${gradingNote ? `, ${gradingNote}` : ""}.`,
        },
        {
          id: "teachers", label: "Assign class teachers", done: data.classes.length > 0 && unassigned.length === 0,
          note: data.classes.length === 0
            ? "No classes yet, so there are no class teachers to assign."
            : unassigned.length === 0
              ? `All ${data.classes.length} classes have a class teacher.`
              : `${assignedCount} of ${data.classes.length} assigned. ${unassigned.map((c) => c.name).join(" and ")} ${unassigned.length === 1 ? "is" : "are"} open.`,
        },
        {
          id: "fees", label: "Fee structure", done: (data.feeItemsCount ?? 0) > 0,
          // null: the person may not read fee items, so there is nothing to count. Say that, not "none set up".
          note: data.feeItemsCount === null
            ? "Your account can't read fee items, so this can't be checked here. Someone with access to Fees can see them."
            : data.feeItemsCount > 0
              ? `${data.feeItemsCount} fee items set up for ${data.term?.name ?? "this term"}.`
              : "No fee items have been set up for this term yet.",
        },
        {
          id: "branding", label: caps.schoolCrest ? "School crest and accent" : "School accent", done: caps.schoolCrest ? Boolean(logoUrl) : true,
          note: !caps.schoolCrest
            ? `The accent is ${accentFor(savedAccent).name}. Change it any time.`
            : logoUrl
              ? `A crest is set and the accent is ${accentFor(savedAccent).name}. Change either any time.`
              : "No crest uploaded yet — the school's initials are shown instead.",
        },
        {
          id: "payment", label: "Payment methods", done: paymentSet,
          note: paymentSet
            ? "Parents see these on the Fees screen and pay externally, then upload proof."
            : "No paybill, till, or bank details set up yet — parents can't see how to pay.",
        },
        {
          id: "roll", label: "Roll learners forward", done: false,
          note: `${data.activeStudents.toLocaleString()} learners are enrolled and ready to move up a form next term.`,
        },
      ]
    : [];
  // A step is shown only where the backend can do it.
  const hidden = new Set<string>([
    ...(caps.feeSetup ? [] : ["fees"]),
    ...(caps.paymentMethods ? [] : ["payment"]),
    ...(caps.changeClassTeacher ? [] : ["teachers"]),
    ...(caps.promoteClass ? [] : ["roll"]),
  ]);
  const steps = allSteps.filter((s) => !hidden.has(s.id));
  const done = steps.filter((s) => s.done).length;

  return (
    <>
      <PageHead
        eyebrow="School settings"
        title={data?.term ? `Set up ${data.term.name}` : "Set up this term"}
        blurb={`Do these in any order and come back as often as you need.${caps.feeSetup ? " Nothing here is visible to parents until the fee structure is published." : ""}`}
      />

      <div className="max-w-[720px] px-7 py-6">
        <div className="mb-5 overflow-hidden rounded-xl border border-line">
          <header className="border-b border-line-soft px-4 py-3">
            <h2 className="text-[13px] font-semibold">School details</h2>
          </header>
          <form onSubmit={handleSaveDetails} className="grid gap-3 px-4 py-3.5">
            <div className="grid gap-3" style={{ gridTemplateColumns: "1.4fr 1fr" }}>
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-semibold">School name</span>
                <input
                  value={schoolName}
                  onChange={(e) => setSchoolName(e.target.value)}
                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-semibold">County</span>
                <input
                  value={schoolCounty}
                  onChange={(e) => setSchoolCounty(e.target.value)}
                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                />
              </label>
            </div>
            <label className="block">
              <span className="mb-1.5 block text-[12px] font-semibold">MOE registration (optional)</span>
              <input
                value={schoolMoe}
                onChange={(e) => setSchoolMoe(e.target.value)}
                placeholder="e.g. MOE/SEC/1234"
                className="w-full max-w-[280px] rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none"
              />
            </label>
            <div>
              <Button type="submit" variant="primary" disabled={savingDetails}>
                {savingDetails ? "Saving…" : "Save school details"}
              </Button>
            </div>
          </form>
        </div>

        {caps.schoolLevel && (
          <div className="mb-5 overflow-hidden rounded-xl border border-line">
            <header className="border-b border-line-soft px-4 py-3">
              <h2 className="text-[13px] font-semibold">School type</h2>
            </header>
            <form onSubmit={handleSaveLevel} className="grid gap-3 px-4 py-3.5">
              {tenant.level_known === false && (
                <p className="flex items-start gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
                  <span aria-hidden>!</span>
                  <span>This school's type isn't set (or your account can't read it), so every level is listed when classes and subjects are added. Choose the type below to list only the levels this school runs.</span>
                </p>
              )}
              <label className="block">
                <span className="mb-1.5 block text-[12px] font-semibold">What kind of school is this?</span>
                <select
                  value={schoolLevel}
                  onChange={(e) => setSchoolLevel(e.target.value as Tenant["level"] | "")}
                  className="w-full max-w-[420px] rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
                >
                  {schoolLevel === "" && <option value="">Not set — choose one</option>}
                  {SCHOOL_LEVEL_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              {schoolLevel !== "" && (
                <p className="text-[12.5px] leading-relaxed text-ink-muted">
                  Classes and subjects can be added at: {levelsForTenant(schoolLevel).map((l) => LEVELS[l].label).join(", ")}.
                </p>
              )}
              <div>
                <Button type="submit" variant="primary" disabled={savingLevel || schoolLevel === "" || (tenant.level_known !== false && schoolLevel === tenant.level)}>
                  {savingLevel ? "Saving…" : "Save school type"}
                </Button>
              </div>
            </form>
          </div>
        )}

        {error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load term setup: {error.message}
          </p>
        ) : pending || !data ? (
          <>
            <div className="mb-5 flex items-center gap-3">
              <Skeleton className="h-2 flex-1" />
              <Skeleton className="h-3 w-12" />
            </div>
            <div className="grid gap-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="overflow-hidden rounded-xl border border-line-soft px-4 py-3.5">
                  <Skeleton className="h-3.5 w-48" />
                  <Skeleton className="mt-2 h-3 w-64" />
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="mb-5 flex items-center gap-3">
              <div className="h-2 flex-1 overflow-hidden rounded bg-sunken">
                <div className="h-2 rounded bg-ok-dot transition-[width]" style={{ width: `${(done / steps.length) * 100}%` }} />
              </div>
              <span className="font-mono text-[12px] text-ink-muted">{done} of {steps.length}</span>
            </div>

            <ol className="grid gap-2">
              {steps.map((s) => {
                const expanded = open === s.id;
                return (
                  <li key={s.id} className="overflow-hidden rounded-xl border" style={{ borderColor: expanded ? "var(--accent)" : "#E2E6E2" }}>
                    <button onClick={() => setOpen(expanded ? null : s.id)} aria-expanded={expanded}
                      className="flex w-full items-center gap-3.5 px-4 py-3.5 text-left">
                      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full text-[12px] font-bold"
                        style={s.done ? { background: "#E3EFE7", color: "#1B4D2E" } : { background: "#F1F4F1", color: "#9AA69E" }}>
                        {s.done ? "✓" : ""}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[14px] font-semibold">{s.label}</span>
                        <span className="mt-0.5 block text-[12.5px] text-ink-muted">{s.note}</span>
                      </span>
                      <span aria-hidden className="text-ink-faint">{expanded ? "−" : "+"}</span>
                    </button>

                    {expanded && (
                      <div className="border-t border-line-soft bg-page px-4 py-3.5">
                        {s.id === "term" ? (
                          <form onSubmit={handleCreateTerm} className="grid gap-3">
                            {data.term && (
                              <p className="text-[12.5px] leading-relaxed text-ink-muted">
                                Starting a new term ends {data.term.name} and makes this the current one everywhere in the app.
                              </p>
                            )}
                            <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr" }}>
                              <label className="block">
                                <span className="mb-1.5 block text-[12px] font-semibold">Term</span>
                                <select
                                  value={termIndex}
                                  onChange={(e) => setTermIndex(Number(e.target.value) as 1 | 2 | 3)}
                                  className="w-full rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
                                >
                                  <option value={1}>Term 1</option>
                                  <option value={2}>Term 2</option>
                                  <option value={3}>Term 3</option>
                                </select>
                              </label>
                              <label className="block">
                                <span className="mb-1.5 block text-[12px] font-semibold">Year</span>
                                <input
                                  type="number"
                                  value={termYear}
                                  onChange={(e) => setTermYear(Number(e.target.value))}
                                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                                />
                              </label>
                            </div>
                            <div className="grid gap-3" style={{ gridTemplateColumns: "1fr 1fr" }}>
                              <label className="block">
                                <span className="mb-1.5 block text-[12px] font-semibold">Starts on</span>
                                <input
                                  type="date"
                                  value={termStartsOn}
                                  onChange={(e) => setTermStartsOn(e.target.value)}
                                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                                />
                              </label>
                              <label className="block">
                                <span className="mb-1.5 block text-[12px] font-semibold">Ends on</span>
                                <input
                                  type="date"
                                  value={termEndsOn}
                                  onChange={(e) => setTermEndsOn(e.target.value)}
                                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                                />
                              </label>
                            </div>
                            <div>
                              <Button type="submit" variant="primary" disabled={savingTerm}>
                                {savingTerm ? "Saving…" : data.term ? "Start this term" : "Create the first term"}
                              </Button>
                            </div>
                            <TermsOfYearSection listKey={reloadKey} onArchived={reload} />
                          </form>
                        ) : s.id === "classes" ? (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="max-w-[420px] text-[12.5px] leading-relaxed text-ink-muted">
                              Classes, streams and their class teachers are set up under Classes, not here.
                            </p>
                            <Button variant="primary" onClick={() => navigate("../admin/classes")}>Go to Classes</Button>
                          </div>
                        ) : s.id === "fees" ? (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="max-w-[420px] text-[12.5px] leading-relaxed text-ink-muted">
                              {data.term
                                ? "Fee items for the current term are set up under Fees."
                                : "A current term is needed first — set up Term dates above, then come back here."}
                            </p>
                            <Button variant="primary" disabled={!data.term} onClick={() => navigate("../admin/fees")}>Go to Fees</Button>
                          </div>
                        ) : s.id === "branding" ? (
                          <div className="grid gap-5">
                          {caps.schoolCrest && (
                          <form onSubmit={handleSaveCrest} className="flex flex-wrap items-end gap-3">
                            <div className="grid h-16 w-16 shrink-0 place-items-center overflow-hidden rounded-lg border border-line bg-white">
                              {logoUrl ? (
                                <img src={logoUrl} alt="School crest" className="h-full w-full object-contain" />
                              ) : (
                                <span className="text-[11px] text-ink-faint">No crest</span>
                              )}
                            </div>
                            <label className="block min-w-[200px] flex-1">
                              <span className="mb-1.5 block text-[12px] font-semibold">Replace crest</span>
                              <input
                                key={crestFile ? "has-file" : "no-file"}
                                type="file"
                                accept="image/*"
                                onChange={(e) => setCrestFile(e.target.files?.[0] ?? null)}
                                className="block text-[12.5px]"
                              />
                            </label>
                            <Button type="submit" variant="primary" disabled={!crestFile || savingCrest}>
                              {savingCrest ? "Uploading…" : "Save crest"}
                            </Button>
                          </form>
                          )}
                          <div className="flex flex-wrap items-end gap-3">
                            <div className="min-w-[200px] flex-1">
                              <span className="mb-1.5 block text-[12px] font-semibold">Accent colour</span>
                              <div className="flex flex-wrap gap-2.5">
                                {schoolAccents.map((a) => (
                                  <button
                                    key={a.hex}
                                    type="button"
                                    onClick={() => setAccent(a.hex)}
                                    aria-label={a.name}
                                    aria-pressed={accent === a.hex}
                                    title={a.name}
                                    className="h-9 w-9 rounded-[10px]"
                                    style={{ background: a.hex, boxShadow: accent === a.hex ? "0 0 0 2px #fff, 0 0 0 4px #16201A" : undefined }}
                                  />
                                ))}
                              </div>
                              <p className="mt-2 text-[12px] text-ink-faint">
                                Used on the header, primary buttons and the active menu item. Every option is readable on white.
                              </p>
                            </div>
                            <Button variant="primary" disabled={accent === savedAccent || savingAccent} onClick={() => void handleSaveAccent()}>
                              {savingAccent ? "Saving…" : "Save accent"}
                            </Button>
                          </div>
                          </div>
                        ) : s.id === "payment" ? (
                          <form onSubmit={handleSavePayment} className="grid gap-3">
                            <p className="text-[12px] leading-relaxed text-ink-muted">
                              {tenant.country === "KE"
                                ? "These are what parents see under How to pay: they pay to whichever the school uses and send proof for the bursar to confirm. To let parents pay with an M-Pesa prompt on their phone instead, connect your own paybill under Fees, in Connect M-Pesa."
                                : tenant.country === "KE"
                                ? "Real-time M-Pesa auto-pay isn't wired up yet — for now, parents pay to whichever of these the school uses and upload proof for the bursar to confirm."
                                : "Automated payment isn't wired up yet — for now, parents pay to whichever of these the school uses and upload proof for the bursar to confirm."}
                            </p>
                            <div className="grid gap-2.5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))" }}>
                              <label className="block">
                                {/* "Paybill"/"Till" are Safaricom-specific terms — the columns
                                    themselves are plain free text, so a non-Kenyan school gets
                                    a generic label over the same field rather than confusing
                                    M-Pesa terminology. */}
                                <span className="mb-1.5 block text-[12px] font-semibold">{tenant.country === "KE" ? "Paybill number" : "Payment reference 1"}</span>
                                <input
                                  value={paybill}
                                  onChange={(e) => {
                                    setPaybill(e.target.value);
                                    // An account number only goes beside a paybill (the API refuses one without), so emptying the paybill empties it too.
                                    if (e.target.value.trim() === "") setPaybillAccount("");
                                  }}
                                  placeholder={tenant.country === "KE" ? "e.g. 522533" : "e.g. account or reference number"}
                                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none"
                                />
                              </label>
                              <label className="block">
                                  <span className="mb-1.5 block text-[12px] font-semibold">{tenant.country === "KE" ? "Paybill account number" : "Account for payment reference 1"}</span>
                                  <input
                                    value={paybillAccount}
                                    onChange={(e) => setPaybillAccount(e.target.value)}
                                    disabled={paybill.trim() === ""}
                                    maxLength={40}
                                    placeholder={paybill.trim() === "" ? "Add the paybill number first" : "e.g. the school's account number"}
                                    aria-describedby="paybill-account-hint"
                                    className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none disabled:bg-[#F4F6F4] disabled:text-ink-faint"
                                  />
                                </label>
                              <label className="block">
                                <span className="mb-1.5 block text-[12px] font-semibold">{tenant.country === "KE" ? "Till number" : "Payment reference 2"}</span>
                                <input
                                  value={till}
                                  onChange={(e) => setTill(e.target.value)}
                                  placeholder={tenant.country === "KE" ? "e.g. 5028417" : "e.g. a second reference number"}
                                  className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 font-mono text-[13px] outline-none"
                                />
                              </label>
                            </div>
                            <p id="paybill-account-hint" className="-mt-1 text-[11.5px] leading-snug text-ink-faint">
                                The account number is what parents type as the account when they pay to the paybill. If it is each child's admission number, leave it empty and say so in the note below.
                              </p>
                            <label className="block">
                              <span className="mb-1.5 block text-[12px] font-semibold">Bank details</span>
                              <input
                                value={bankDetails}
                                onChange={(e) => setBankDetails(e.target.value)}
                                placeholder="e.g. Equity Bank, Acc 0123456789"
                                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                              />
                            </label>
                            <label className="block">
                              <span className="mb-1.5 block text-[12px] font-semibold">Notes for parents (optional)</span>
                              <input
                                value={paymentNotes}
                                onChange={(e) => setPaymentNotes(e.target.value)}
                                placeholder="e.g. Use your child's admission number as the account reference"
                                className="w-full rounded-md border border-[#D3DAD5] px-3 py-2 text-[13px] outline-none"
                              />
                            </label>
                            <div>
                              <Button type="submit" variant="primary" disabled={savingPayment}>
                                {savingPayment ? "Saving…" : "Save payment methods"}
                              </Button>
                            </div>
                          </form>
                        ) : s.id === "teachers" ? (
                          unassigned.length === 0 ? (
                            <p className="text-[12.5px] leading-relaxed text-ink-muted">Every class already has a class teacher assigned.</p>
                          ) : (
                            <div className="grid gap-2">
                              {unassigned.map((c) => (
                                <ClassTeacherRow key={c.id} classId={c.id} className={c.name} teachers={data.teacherOptions} toast={toast} onAssigned={reload} />
                              ))}
                              <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
                                A class with no teacher cannot have attendance taken, which is why this blocks the first day
                                rather than the fee structure.
                              </p>
                            </div>
                          )
                        ) : s.id === "subjects" ? (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="max-w-[420px] text-[12.5px] leading-relaxed text-ink-muted">
                              Subjects, and who teaches which one in each class, are set up per class — under Classes, next to that
                              class's Timetable link.
                            </p>
                            <Button variant="primary" onClick={() => navigate("../admin/classes")}>Go to Classes</Button>
                          </div>
                        ) : s.id === "roll" ? (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="max-w-[420px] text-[12.5px] leading-relaxed text-ink-muted">
                              {caps.nextYearClasses ? ROLL_FORWARD_NOTE_API : (
                                <>
                                  There's no blanket "bump everyone" — each class teacher reviews their own roster and picks who's
                                  promoted, who repeats, and who's leaving. Under Classes, next to that class's Timetable link.
                                </>
                              )}
                            </p>
                            <Button variant="primary" onClick={() => navigate("../admin/classes")}>Go to Classes</Button>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="max-w-[420px] text-[12.5px] leading-relaxed text-ink-muted">{s.note}</p>
                            <Button variant="primary" onClick={() => toast(`Opening ${s.label.toLowerCase()}`)}>
                              {s.done ? "Review" : "Set up"}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </>
        )}

        {caps.feeSetup && (
          <div className="mt-5 rounded-xl bg-sunken p-4">
            <h2 className="text-[13px] font-semibold">When you publish the fee structure</h2>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-ink-muted">
              Every parent sees the invoice in the app once learners are billed. Changing a fee item later only affects
              invoices created after the change.
            </p>
          </div>
        )}

        <>
            <AdmissionNumbersCard tenantId={tenant.id} />
            <DataRetentionCard tenantId={tenant.id} />
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-white p-5">
              <div>
                <h2 className="text-[14px] font-semibold">School operations</h2>
                <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">
                  Manage learner exeats, library catalogue &amp; loans, boarding houses &amp; bed allocations, and NEMIS records.
                </p>
              </div>
              <Button variant="primary" onClick={() => navigate("../admin/operations")}>Open operations</Button>
            </div>
          </>

        {caps.aiSettings && <AiSettings tenantId={tenant.id} />}
      </div>
    </>
  );
}

function ClassTeacherRow({ classId, className, teachers, toast, onAssigned }: {
  classId: string; className: string;
  teachers: Pick<Profile, "id" | "full_name">[];
  toast: ToastFn;
  onAssigned: () => void;
}) {
  const [teacherId, setTeacherId] = useState("");
  const [saving, setSaving] = useState(false);

  async function assign() {
    if (!teacherId) { toast("Choose a teacher first.", "error"); return; }
    setSaving(true);
    try {
      await setClassTeacher(classId, teacherId);
      toast(`Class teacher assigned for ${className}.`);
      onAssigned();
    } catch (err) {
      toast(err instanceof Error ? `Could not assign a class teacher: ${err.message}` : "Could not assign a class teacher.", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5 rounded-lg bg-white px-3.5 py-2.5">
      <span className="min-w-0 flex-1 text-[13px] font-medium">{className}</span>
      <select
        value={teacherId}
        onChange={(e) => setTeacherId(e.target.value)}
        aria-label={`Class teacher for ${className}`}
        className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
      >
        <option value="">Choose a teacher</option>
        {teachers.map((t) => <option key={t.id} value={t.id}>{t.full_name}</option>)}
      </select>
      <Button variant="primary" disabled={saving} onClick={() => void assign()}>{saving ? "Assigning…" : "Assign"}</Button>
    </div>
  );
}
