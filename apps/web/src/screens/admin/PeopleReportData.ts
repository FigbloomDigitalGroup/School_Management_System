import { fetchClassesOverview, fetchPeopleRoster } from "@figbloom/shared";
import { useQuery } from "../../lib/queryCache";

/**
 * The reads behind the people reports (class lists, enrolment, staff list). They are the reads the People and Classes screens make
 * (`fetchPeopleRoster`, `fetchClassesOverview`), each page by page to the end, so nothing is cut at a page. Both reports use one cache entry per
 * read, so moving from one report to another does not read the school again. The API decides who may read: a refusal comes back as the error.
 */
export const peopleReportKey = (tenantId: string, ...parts: string[]) => [tenantId, "people-report", ...parts].join(":");

export function usePeopleRosterQuery(tenantId: string) {
  return useQuery(peopleReportKey(tenantId, "roster"), () => fetchPeopleRoster(tenantId), { staleTime: 30_000 });
}

export function useClassesOverviewQuery(tenantId: string) {
  return useQuery(peopleReportKey(tenantId, "classes"), () => fetchClassesOverview(tenantId), { staleTime: 30_000 });
}
