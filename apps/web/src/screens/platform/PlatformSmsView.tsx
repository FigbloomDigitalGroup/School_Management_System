import { smsAccountBadge, smsAccountLabel, smsBalanceText, smsCount, smsOwnUsageNote, type PlatformSmsSchool } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { DataTable, type Column } from "../../components/ui/DataTable";
import { TextField } from "../../components/ui/Field";
import { StatCard } from "../../components/ui/StatCard";

/** The limit being typed for one school. */
export interface SmsLimitEdit {
  schoolId: string;
  text: string;
  /** What is wrong with the number, or why the save was refused. */
  error: string | null;
  saving: boolean;
}

export interface PlatformSmsViewProps {
  configured: boolean;
  balance: number | null;
  /** Every school, with any limit already saved on this page applied. */
  schools: PlatformSmsSchool[];
  /** How many schools there are before the filter. */
  total: number;
  filter: string;
  edit: SmsLimitEdit | null;
  onFilter: (value: string) => void;
  onEdit: (school: PlatformSmsSchool) => void;
  /** Opens the "SMS account" dialog of a school. */
  onAccount: (school: PlatformSmsSchool) => void;
  onEditText: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
}

/**
 * The platform console's "SMS" page: whether Figbloom's Celcom account is on, what credit it has left, and every school's monthly text limit
 * and use this month, with the limit changed in place. Figbloom bills the schools, so this shows counts, not prices. The parent loads and saves;
 * this only shows.
 */
export function PlatformSmsView({ configured, balance, schools, total, filter, edit, onFilter, onEdit, onAccount, onEditText, onSave, onCancel }: PlatformSmsViewProps) {
  const working = edit?.saving ?? false;

  const columns: Column<PlatformSmsSchool>[] = [
    { key: "school", header: "School", width: "1.6fr", render: (s) => <span className="font-medium">{s.name}</span> },
    {
      key: "account",
      header: "SMS account",
      width: "2.2fr",
      render: (s) => {
        const own = s.own_account;
        const badge = own ? smsAccountBadge(own) : null;
        return (
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={own ? "text-[13px] font-medium" : "text-[13px] text-ink-muted"}>{smsAccountLabel(own)}</span>
              {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
            </div>
            <div className="mt-1.5">
              <Button onClick={() => onAccount(s)} disabled={working} aria-label={`Change the SMS account for ${s.name}`}>SMS account</Button>
            </div>
          </div>
        );
      },
    },
    {
      key: "used",
      header: "Used this month",
      width: "1.3fr",
      align: "right",
      render: (s) => {
        const ownNote = smsOwnUsageNote(s.own_account);
        return (
          <div className="min-w-0">
            <span className="inline-flex items-center justify-end gap-2">
              <span className="font-mono text-[12.5px]">{smsCount(s.used_this_month)}</span>
              {/* the limit only means something on Figbloom's account */}
              {!s.own_account && s.monthly_limit > 0 && s.used_this_month >= s.monthly_limit && <Badge tone="warn">At limit</Badge>}
            </span>
            {ownNote && <div className="mt-1 text-[11.5px] leading-snug text-ink-muted">{ownNote}</div>}
          </div>
        );
      },
    },
    {
      key: "limit",
      header: "Monthly limit",
      width: "2fr",
      render: (s) => {
        if (edit?.schoolId === s.school_id) {
          return (
            <form
              className="flex flex-wrap items-start gap-2"
              onSubmit={(e) => { e.preventDefault(); if (!working) onSave(); }}
            >
              <div className="w-[120px]">
                <TextField
                  id={`sms-limit-${s.school_id}`}
                  label="Monthly limit"
                  inputMode="numeric"
                  autoComplete="off"
                  value={edit.text}
                  disabled={working}
                  error={edit.error ?? undefined}
                  onChange={(e) => onEditText(e.target.value)}
                />
              </div>
              <div className="mt-[26px] flex gap-2">
                <Button type="submit" variant="primary" disabled={working}>{working ? "Saving…" : "Save"}</Button>
                <Button type="button" onClick={onCancel} disabled={working}>Cancel</Button>
              </div>
            </form>
          );
        }
        return (
          <span className="inline-flex items-center gap-2.5">
            <span className="font-mono text-[12.5px]">{smsCount(s.monthly_limit)}</span>
            {s.own_account ? <span className="text-[11.5px] text-ink-faint">not applied</span> : s.monthly_limit === 0 && <Badge tone="muted">Cannot send</Badge>}
            <Button onClick={() => onEdit(s)} disabled={working} aria-label={`Change the monthly limit for ${s.name}`}>Change</Button>
          </span>
        );
      },
    },
  ];

  return (
    <div className="grid gap-5 px-7 py-6">
      <section aria-label="Figbloom's text messages" className="grid max-w-[640px] grid-cols-1 gap-3 sm:grid-cols-2">
        <StatCard label="Text messages" value={configured ? "On" : "Off"} sub={configured ? "Celcom Africa is set up" : "Not set up: no school can send until it is"} alarming={!configured} />
        <StatCard label="Celcom balance" value={smsBalanceText(balance)} sub={balance === null ? "Celcom did not give a balance" : "credit left on Figbloom's account"} />
      </section>

      <DataTable
        title="Schools"
        rowsLabel="schools"
        columns={columns}
        rows={schools}
        rowKey={(s) => s.school_id}
        minWidth="960px"
        filters={
          <div className="w-[240px]">
            <TextField id="sms-school-filter" label="Find a school" placeholder="Part of its name" value={filter} onChange={(e) => onFilter(e.target.value)} />
          </div>
        }
        empty={total === 0
          ? { title: "No schools yet", body: "Schools appear here once they are on Figbloom." }
          : { title: "No school matches", body: "Check the spelling, or clear the box to see every school." }}
      />
      <p className="max-w-[640px] text-[12.5px] leading-relaxed text-ink-faint">
        A school can send up to its monthly limit; 1,000 unless you set another. A limit of 0 means the school cannot send. Texts a school sent in the
        month so far are counted as the phone company counts them: a long message is 2 or 3 texts. Changing a limit asks you to confirm your password.
      </p>
      <p className="max-w-[640px] text-[12.5px] leading-relaxed text-ink-faint">
        A school can instead send through its own Celcom or Onfon account. Its texts are then not billed by Figbloom, are not counted above and are not
        held to the monthly limit (the limit stays saved and applies again if the school goes back to Figbloom&apos;s account). Until a test passes on
        the school&apos;s own account its texts are not sent at all. Connecting, changing or disconnecting an account asks you to confirm your password.
      </p>
    </div>
  );
}
