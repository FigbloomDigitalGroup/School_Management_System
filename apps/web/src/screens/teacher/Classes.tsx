import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchMyClasses, onApi, setupCapabilities, type MyClassRow } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useAsync } from "../../lib/useAsync";
import { useTenantSession } from "../../lib/sessionContext";
import { PromoteClass } from "../admin/PromoteClass";
import { TeacherClassActions, mayPromoteMyClass } from "./ClassActions";

/**
 * "My classes" — the roster a teacher is actually assigned to, whether as
 * class teacher or a subject teacher, with one tap through to the two things
 * they'd come here to do next: take attendance or open the gradebook. The CLASS TEACHER of a class also gets Promote (API build only): it
 * opens the same window as the admin Classes page, which reads the class by itself (the class teacher may promote their own class and no other).
 */
export function TeacherClasses() {
  const { profile, tenant } = useTenantSession();
  const navigate = useNavigate();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => fetchMyClasses(profile.id), [profile.id, reloadKey]);
  const [promotingFrom, setPromotingFrom] = useState<MyClassRow | null>(null);
  const canPromote = onApi() && setupCapabilities().promoteClass;

  return (
    <>
      <PageHead
        eyebrow="Teaching"
        title="My classes"
        blurb={data ? `${data.length} class${data.length === 1 ? "" : "es"} you teach or lead.` : "Loading your classes…"}
      />

      <div className="px-7 py-6">
        {error ? (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load your classes: {error.message}
          </p>
        ) : loading || !data ? (
          <TableSkeleton rows={6} />
        ) : (
          <DataTable
            columns={[
              { key: "name", header: "Class", width: "1.4fr", render: (c: MyClassRow) => <Cell sub={c.stream ?? undefined}>{c.name}</Cell> },
              {
                key: "role", header: "Your role",
                render: (c: MyClassRow) => c.class_teacher_id === profile.id
                  ? <Badge tone="ok">Class teacher</Badge>
                  : <Badge tone="muted">Subject teacher</Badge>,
              },
              {
                key: "subjects", header: "Subjects you teach here", width: "1.6fr",
                render: (c: MyClassRow) => c.subjects.length
                  ? <span className="text-[13px]">{c.subjects.join(", ")}</span>
                  : <span className="text-[12.5px] text-ink-faint">None assigned</span>,
              },
              { key: "learners", header: "Learners", align: "right", render: (c: MyClassRow) => <Mono>{c.learnerCount}</Mono> },
              {
                key: "actions", header: "", align: "right", width: "1.2fr",
                render: (c: MyClassRow) => (
                  <TeacherClassActions
                    canPromote={mayPromoteMyClass(c, profile.id, canPromote)}
                    onAttendance={() => navigate(`../teacher/attendance?class=${c.id}`)}
                    onGradebook={() => navigate(`../teacher/gradebook?class=${c.id}`)}
                    onPromote={() => setPromotingFrom(c)}
                  />
                ),
              },
            ]}
            rows={data}
            rowKey={(c) => c.id}
            minWidth="760px"
            empty={{ title: "No classes assigned yet.", body: "Ask the school office to assign you as a class teacher or to a subject." }}
          />
        )}
      </div>

      {promotingFrom && (
        <PromoteClass
          sourceClass={promotingFrom}
          allClasses={[]}
          tenantId={tenant.id}
          authorId={profile.id}
          onClose={() => setPromotingFrom(null)}
          onDone={() => { setPromotingFrom(null); setReloadKey((k) => k + 1); }}
        />
      )}
    </>
  );
}
