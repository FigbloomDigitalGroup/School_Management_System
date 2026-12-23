import { useMemo, useState } from "react";
import {
  apiDisconnectSchoolSmsConnection, apiPlatformSms, apiPlatformSmsConnection, apiSetSchoolSmsConnection, apiSetSchoolSmsLimit, apiTestSchoolSmsConnection, checkSmsConnection,
  filterSmsSchools, parseSmsLimit, smsAccountErrorText, smsCount, smsTestResultText, userMessage,
  type PlatformSmsConnection, type PlatformSmsOwnAccountSummary, type PlatformSmsSchool, type SmsAccountChoice,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { PlatformSmsView, type SmsLimitEdit } from "./PlatformSmsView";
import { SmsAccountDialogView, type SmsAccountDialogState } from "./SmsAccountDialogView";
import { afterKeysSaved, openSmsAccountDialog, withChoice, withField, withServerState } from "./smsAccountDialogState";

/** The platform page's row for an own account, from what the API says about the connection (the month's own-account use is kept from the page). */
function summaryOf(connection: PlatformSmsConnection, usedThisMonth: number): PlatformSmsOwnAccountSummary {
  return { provider: connection.provider, sender_id: connection.sender_id, verified: connection.verified, last_test_outcome: connection.last_test_outcome, used_this_month: usedThisMonth };
}

/**
 * Platform "SMS" (`GET /v1/platform/sms`, `PUT /v1/platform/schools/{schoolId}/sms-limit`; apps/api/docs/SMS.md): Figbloom's one Celcom account,
 * and each school's monthly text limit and use. Changing a limit needs a recent sign-in: the app's client asks for the password and retries.
 *
 * A school can send through its own Celcom or Onfon account instead (apps/api/docs/SMS-SCHOOL-ACCOUNTS.md): the "SMS account" dialog connects,
 * tests and disconnects it. Saving and disconnecting need a recent sign-in the same way. The keys exist only in the dialog's state and are
 * cleared the moment they are saved, and when the dialog is cancelled or closed.
 */
export function ApiPlatformSms() {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => apiPlatformSms(), [reloadKey], { cache: false });
  const [filter, setFilter] = useState("");
  const [edit, setEdit] = useState<SmsLimitEdit | null>(null);
  // limits saved on this page, shown at once without reading every school again
  const [saved, setSaved] = useState<Record<string, number>>({});
  // own accounts changed in the dialog, shown at once: null = back on Figbloom's account
  const [accounts, setAccounts] = useState<Record<string, PlatformSmsOwnAccountSummary | null>>({});
  const [dialog, setDialog] = useState<SmsAccountDialogState | null>(null);

  const schools = useMemo<PlatformSmsSchool[]>(
    () => (data?.schools ?? []).map((s) => {
      const withLimit = s.school_id in saved ? { ...s, monthly_limit: saved[s.school_id]! } : s;
      return s.school_id in accounts ? { ...withLimit, own_account: accounts[s.school_id]! } : withLimit;
    }),
    [data, saved, accounts],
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

  // ---- the "SMS account" dialog

  function openAccount(school: PlatformSmsSchool): void {
    setDialog(openSmsAccountDialog(school));
    // can this server keep keys, and what is the account like now
    void apiPlatformSmsConnection(school.school_id).then(
      (state) => {
        setDialog((d) => (d && d.schoolId === school.school_id
          ? withServerState(d, state.available, state.connection ? summaryOf(state.connection, d.current?.used_this_month ?? 0) : null)
          : d));
      },
      // not fatal: saving says what is wrong if it matters
      () => {},
    );
  }

  /** Records what the API says the school's account is now, in the page and in the dialog. */
  function applyConnection(schoolId: string, connection: PlatformSmsConnection | null): void {
    const used = schools.find((s) => s.school_id === schoolId)?.own_account?.used_this_month ?? 0;
    const next = connection ? summaryOf(connection, used) : null;
    setAccounts((m) => ({ ...m, [schoolId]: next }));
    setDialog((d) => (d && d.schoolId === schoolId ? { ...d, current: next } : d));
  }

  function changeDialog(patch: Partial<SmsAccountDialogState>): void {
    setDialog((d) => (d ? { ...d, ...patch } : d));
  }

  async function saveAccount(): Promise<void> {
    if (!dialog || dialog.busy || dialog.choice === "figbloom") return;
    const checked = checkSmsConnection({ provider: dialog.choice, senderId: dialog.senderId, apiKey: dialog.apiKey, accountId: dialog.accountId });
    if (!checked.ok) {
      changeDialog({ problems: checked.problems, error: null });
      return;
    }
    const id = dialog.schoolId;
    changeDialog({ problems: {}, error: null, busy: "saving", test: null });
    try {
      const connection = await apiSetSchoolSmsConnection(id, checked.value);
      applyConnection(id, connection);
      // the keys are saved on the server: they leave this page's memory now
      setDialog((d) => (d && d.schoolId === id ? afterKeysSaved(d, summaryOf(connection, d.current?.used_this_month ?? 0)) : d));
    } catch (err) {
      setDialog((d) => (d && d.schoolId === id ? { ...d, busy: null, error: smsAccountErrorText(err) } : d));
    }
  }

  async function testAccount(): Promise<void> {
    if (!dialog || dialog.busy || !dialog.current) return;
    const id = dialog.schoolId;
    const provider = dialog.current.provider;
    changeDialog({ error: null, busy: "testing", test: null });
    try {
      const result = await apiTestSchoolSmsConnection(id);
      applyConnection(id, result.connection);
      setDialog((d) => (d && d.schoolId === id ? { ...d, busy: null, test: smsTestResultText(result, provider) } : d));
    } catch (err) {
      setDialog((d) => (d && d.schoolId === id ? { ...d, busy: null, error: smsAccountErrorText(err) } : d));
    }
  }

  async function disconnectAccount(): Promise<void> {
    if (!dialog || dialog.busy) return;
    const id = dialog.schoolId;
    const name = dialog.schoolName;
    changeDialog({ error: null, busy: "disconnecting" });
    try {
      await apiDisconnectSchoolSmsConnection(id);
      setAccounts((m) => ({ ...m, [id]: null }));
      setDialog(null);
      toast(`${name} now sends texts through Figbloom's account again.`);
    } catch (err) {
      setDialog((d) => (d && d.schoolId === id ? { ...d, busy: null, confirmDisconnect: false, error: smsAccountErrorText(err) } : d));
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
          onAccount={openAccount}
          onEditText={(text) => setEdit((e) => (e ? { ...e, text, error: null } : e))}
          onSave={() => void save()}
          onCancel={() => setEdit(null)}
        />
      )}
      {dialog && (
        <SmsAccountDialogView
          state={dialog}
          // a different choice starts the keys again: what was typed for one provider is not kept for another
          onChoice={(choice: SmsAccountChoice) => setDialog((d) => (d ? withChoice(d, choice) : d))}
          onField={(field, value) => setDialog((d) => (d ? withField(d, field, value) : d))}
          onSave={() => void saveAccount()}
          onTest={() => void testAccount()}
          onAskDisconnect={() => changeDialog({ confirmDisconnect: true, error: null })}
          onCancelDisconnect={() => changeDialog({ confirmDisconnect: false })}
          onDisconnect={() => void disconnectAccount()}
          // closing drops the keys with the rest of the dialog
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
