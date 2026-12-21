import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty, reportRowCount } from "../../lib/reportOutput";
import { roleHeading, staffListSpec, type StaffListMember } from "./StaffListReportView";

const m = (over: Partial<StaffListMember> & Pick<StaffListMember, "id" | "full_name">): StaffListMember => ({
  role: "teacher", staff_title: null, email: null, phone: null, ...over,
});

const subjects = [{ id: "s1", name: "Mathematics" }, { id: "s2", name: "English" }, { id: "s3", name: "Kiswahili" }];
const subjectIdsByTeacher = new Map([["t1", ["s1", "s2"]], ["t2", ["gone"]]]);

const staff: StaffListMember[] = [
  m({ id: "t2", full_name: "Zacharia Mutua", phone: "0712 000 111" }),
  m({ id: "t1", full_name: "amina Hassan", staff_title: "Deputy principal", email: "amina@school.test" }),
  m({ id: "a1", full_name: "Joyce Wambui", role: "school_admin", staff_title: "Principal" }),
  m({ id: "d1", full_name: "Peter Kiprop", role: "driver", phone: "0700 111 222" }),
  m({ id: "o1", full_name: "Grace Atieno", role: "staff", staff_title: "Librarian" }),
];

describe("staffListSpec", () => {
  const spec = staffListSpec({ staff, subjects, subjectIdsByTeacher, teacherLabel: "Teacher" });

  it("groups by role in a fixed order, each by name, with a count on the closing line", () => {
    expect(spec.groups.map((g) => g.heading)).toEqual(["Admins", "Teachers", "Drivers", "Other staff"]);
    expect(spec.groups[1]!.rows.map((r) => r.name)).toEqual(["amina Hassan", "Zacharia Mutua"]);
    expect(spec.groups[1]!.totals).toEqual(["2 staff", "", "", "", ""]);
    expect(spec.groups[0]!.totals![0]).toBe("1 member of staff");
    expect(spec.subtitle).toBe("5 staff");
    expect(reportRowCount(spec)).toBe(5);
  });

  it("lists a teacher's subjects by name, and says None set for one with none that exist", () => {
    const [amina, zacharia] = spec.groups[1]!.rows;
    expect(amina!.subjects).toBe("English, Mathematics");
    expect(zacharia!.subjects).toBe("None set");
  });

  it("shows a dash for a subject of anyone who is not a teacher, and for missing title, email or phone", () => {
    const joyce = spec.groups[0]!.rows[0]!;
    expect(joyce).toMatchObject({ title: "Principal", subjects: "—", email: "—", phone: "—" });
  });

  it("has the columns the People screen shows beside a member of staff, and no login", () => {
    expect(spec.columns.map((c) => c.header)).toEqual(["Name", "Title", "Subjects", "Email", "Phone"]);
  });

  it("uses the school's word for a teacher", () => {
    const lecturers = staffListSpec({ staff, subjects, subjectIdsByTeacher, teacherLabel: "Lecturer" });
    expect(lecturers.groups.map((g) => g.heading)).toContain("Lecturers");
    expect(roleHeading("teacher", "Teacher")).toBe("Teachers");
  });

  it("is empty with no staff", () => {
    const none = staffListSpec({ staff: [], subjects, subjectIdsByTeacher, teacherLabel: "Teacher" });
    expect(reportIsEmpty(none)).toBe(true);
    expect(none.subtitle).toBeUndefined();
  });

  it("lists a role it does not know after the others instead of dropping the person", () => {
    const odd = staffListSpec({ staff: [...staff, m({ id: "x", full_name: "Visiting Nurse", role: "school_nurse" })], subjects, subjectIdsByTeacher, teacherLabel: "Teacher" });
    expect(odd.groups.at(-1)!.heading).toBe("School nurse");
  });
});

describe("staff CSV", () => {
  it("quotes a comma and a quote in a name and defuses a leading equals sign", () => {
    const tricky = [
      m({ id: "t9", full_name: 'Mwangi, "Jim" Ochieng', staff_title: "=1+1" }),
    ];
    const csv = reportCsv(staffListSpec({ staff: tricky, subjects, subjectIdsByTeacher, teacherLabel: "Teacher" }), "Role").replace(/^\uFEFF/, "").split("\r\n");
    expect(csv[0]).toBe("Role,Name,Title,Subjects,Email,Phone");
    expect(csv[1]).toBe(`Teachers,"Mwangi, ""Jim"" Ochieng",'=1+1,None set,—,—`);
  });
});
