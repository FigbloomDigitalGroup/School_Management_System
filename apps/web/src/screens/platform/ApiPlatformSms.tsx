import { useMemo, useState } from "react";
import { apiPlatformSms, apiSetSchoolSmsLimit, filterSmsSchools, parseSmsLimit, smsCount, userMessage, type PlatformSmsSchool } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { PlatformSmsView, type SmsLimitEdit } from "./PlatformSmsView";

/**
 * Platform "SMS" (`GET /v1/platform/sms`, `PUT /v1/platform/schools/{schoolId}/sms-limit`; apps/api/docs/SMS.md): Figbloom's one Celcom account,
 * and each school's monthly text limit and use. Changing a limit needs a recent sign-in: the app's client asks for the password and retries.
 */
export function ApiPlatformSms() {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => apiPlatformSms(), [reloadKey], { cache: false });
  const [filter, setFilter] = useState("");
  const [edit, setEdit] = useState<SmsLimitEdit | null>(null);
  // limits saved on this page, shown at once without reading every school again
  const [saved, setSaved] = useState<Record<string, number>>({});

  const schools = useMemo<PlatformSmsSchool[]>(
    () => (data?.schools ?? []).map((s) => (s.school_id in saved ? { ...s, monthly_limit: saved[s.school_id]! } : s)),
    [data, saved],
  );
  const shown = useMemo(() => filterSmsSchools(schools, filter), [schools, filter]);

  async function save(): Promise<void> {
    if (!edit || edit.saving) return;
    const parsed = parseSmsLimit(edit.text);
    if (!parsed.ok) {
      setEdit({ ...edit, error: parsed.message });
      return;
    }
    const school = schools.find((s) => s.school_id === edit.schoolId);
    setEdit({ ...edit, error: null, saving: true });
    try {
      const r = await apiSetSchoolSmsLimit(edit.schoolId, parsed.value);
      setSaved((m) => ({ ...m, [edit.schoolId]: r.monthlyLimit }));
      setEdit(null);
      toast(r.monthlyLimit === 0 ? `${school?.name ?? "The school"} can no longer send texts.` : `${school?.name ?? "The school"} can now send ${smsCount(r.monthlyLimit)} texts a month.`);
    } catch (err) {
      setEdit({ ...edit, error: userMessage(err), saving: false });
    }
  }

  return (
    <>
      <PageHead
        eyebrow="Platform · billing"
        title="SMS"
        blurb="Figbloom's text messages to parents: whether Celcom Africa is on, what credit is left, and how many texts each school may send a month."
        actions={<Button onClick={() => setReloadKey((k) => k + 1)} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</Button>}
      />
      {loading && !data ? (
        <div className="grid gap-5 px-7 py-6">
          <Skeleton className="h-20 w-full max-w-[640px]" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : error || !data ? (
        <div className="px-7 py-6">
          <SectionError what="load the text messages" error={new Error(userMessage(error))} onRetry={() => setReloadKey((k) => k + 1)} boxed />
        </div>
      ) : (
        <PlatformSmsView
          configured={data.configured}
          balance={data.balance}
          schools={shown}
          total={schools.length}
          filter={filter}
          edit={edit}
          onFilter={setFilter}
          onEdit={(s) => setEdit({ schoolId: s.school_id, text: String(s.monthly_limit), error: null, saving: false })}
          onEditText={(text) => setEdit((e) => (e ? { ...e, text, error: null } : e))}
          onSave={() => void save()}
          onCancel={() => setEdit(null)}
        />
      )}
    </>
  );
}
