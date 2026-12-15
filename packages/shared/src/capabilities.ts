import { onApi } from "./backend";

/**
 * What an area can do on the backend this build talks to (FIG-1890). On Supabase everything the screens offer works. On the
 * new API a screen can only offer what the API has an endpoint for: where it has none, the control is not shown, and the
 * shared function behind it throws NotOnApiError so a stray call fails loudly instead of doing nothing.
 *
 * Each flag is one missing endpoint (apps/api/openapi/openapi.yaml). When the API gains it, the flag turns true for the
 * API build, the shared function is given its API branch, and the screen needs no change.
 */

/** Thrown by a shared function that the API cannot do yet. Its message is written for the person using the app. */
export class NotOnApiError extends Error {
  constructor(what: string) {
    super(`${what} is not on the new system yet.`);
    this.name = "NotOnApiError";
  }
}

export function isNotOnApiError(err: unknown): err is NotOnApiError {
  return err instanceof NotOnApiError;
}

/**
 * The school-setup screens: School settings, Classes, Subjects. A flag is true where that backend offers the control. The API side is
 * `PATCH` and `POST .../archive` on classes, `PATCH` on subjects, and `PATCH` and `POST .../archive` on teaching assignments (migration
 * 101); all need the Academics area, which is what opens these pages, so nobody who sees a control here is refused for lack of it.
 * What the API refuses for other reasons (a 400 or 409) reaches the person in the API's own words.
 */
export interface SetupCapabilities {
  /** Change a class's teacher after it was made, in the Classes list and the setup checklist's "Assign class teachers" step. The new teacher must be an active member of staff (400 otherwise). */
  changeClassTeacher: boolean;
  /**
   * Take a class off the list. On Supabase it is deleted. On the API it is ARCHIVED (`POST .../classes/{classId}/archive`): refused with 409
   * while an active learner is in the class, its teaching assignments end, and there is no restore. The screen words it "Archive" on the API.
   */
  deleteClass: boolean;
  /** A class's room: the Room column of the Classes list, and the Room field when a class is made. */
  classRoom: boolean;
  /** API only: change a class's room after it was made, in the Classes list. Supabase never offered it. */
  editClassRoom: boolean;
  /**
   * Promote a class's learners at the year's end. On the API (W2.15, `POST .../classes/{classId}/promotion`) it is ONE call that places learners in a class
   * of a LATER academic year and takes the graduates and leavers off the roll (the reason is stored); "Repeat" is a move into next year's class of the same year-group (a learner
   * who stays is simply not moved), the exam-mean button is not offered, and the families are told by the call itself (`notify_families: true`, migration 149: each
   * guardian account and the learner's own login gets an in-app notice, as Supabase's window sends them; the window always asks for them).
   */
  promoteClass: boolean;
  /**
   * API only: "Set up next year" on the Classes page. A class belongs to one academic year there, and promotion moves learners into a class of a LATER
   * year, so this makes next year's classes (and the year itself, not current) from this year's, before anyone is promoted. Supabase classes have no
   * year, so there is nothing to set up: a class made there already serves any year.
   */
  nextYearClasses: boolean;
  /** Editing a class's timetable: whole-week grid on Supabase, per-period add/edit/archive (`ClassPeriods`) on the API (W1.9). */
  classTimetable: boolean;
  /** Edit a subject once made: its name, code and, where `subjectDetails` is on, its years. The API refuses a code another subject has (409) and changes nothing on an archived subject. */
  editSubject: boolean;
  /** A subject's level and year range, shown and entered when a subject is made, and its core flag read. */
  subjectDetails: boolean;
  /** API only: change a subject's level and its core flag once made, in the Subjects list. Supabase never offered either on a subject that was made. */
  editSubjectLevelAndCore: boolean;
  /**
   * "Add from KICD": subjects made from KICD learning areas, linked to a learning area. Supabase picks from its KICD catalogue; the API picks from the short
   * KICD reference list it serves and makes the school's OWN learning area from each choice before the subject (`kicdChoices.ts`).
   */
  kicdCatalogue: boolean;
  /**
   * API only: a "Learning area" choice on each subject in the Subjects list, to link a subject to one of the school's learning areas (or make one from the
   * subject), so the CBE gradebook can find its strands. Supabase links a subject when it is made from the KICD catalogue, so it has no such choice.
   */
  subjectLearningArea: boolean;
  /** Change or clear who teaches a subject in a class once one is set. The new teacher must be an active member of staff (400 otherwise). */
  changeSubjectTeacher: boolean;
  /** The fee structure step of the setup checklist (counts the term's fee items; on the API, reading them needs the Fees area, and a refused read is said, not shown as 0). */
  feeSetup: boolean;
  /** The "Payment methods" step and form (paybill, till, bank details, a note). On the API only a school administrator may save it, and it asks for the password again (W2.20). */
  paymentMethods: boolean;
  /** Upload the school's crest. */
  schoolCrest: boolean;
  /**
   * API only: the "School type" card in School settings (primary, secondary or combined), which decides the levels offered for a class or subject. It is
   * `PATCH .../school-profile` with `level`; a school administrator may save it. Supabase fixes the kind when the school is made and has no way to change it.
   */
  schoolLevel: boolean;
  /**
   * API only: Playgroup, the year before PP1, can be picked when a class or subject is made (`pickableLevels`). The API database accepts it (migration 180);
   * the old Supabase database keeps its levels in an enum with no such value, so that build never offers it.
   */
  playgroupLevel: boolean;
  /** The AI settings panel. */
  aiSettings: boolean;
}

const SETUP_ON_SUPABASE: SetupCapabilities = {
  changeClassTeacher: true, deleteClass: true, classRoom: true, editClassRoom: false, promoteClass: true, nextYearClasses: false, classTimetable: true,
  editSubject: true, subjectDetails: true, editSubjectLevelAndCore: false, kicdCatalogue: true, subjectLearningArea: false, changeSubjectTeacher: true,
  feeSetup: true, paymentMethods: true, schoolCrest: true, schoolLevel: false, playgroupLevel: false, aiSettings: true,
};

const SETUP_ON_API: SetupCapabilities = {
  changeClassTeacher: true, deleteClass: true, classRoom: true, editClassRoom: true, promoteClass: true, nextYearClasses: true, classTimetable: true,
  editSubject: true, subjectDetails: true, editSubjectLevelAndCore: true, kicdCatalogue: true, subjectLearningArea: true, changeSubjectTeacher: true,
  feeSetup: true, paymentMethods: true, schoolCrest: true, schoolLevel: true, playgroupLevel: true, aiSettings: true,
};

export function setupCapabilities(): SetupCapabilities {
  return onApi() ? SETUP_ON_API : SETUP_ON_SUPABASE;
}

/** The People screen: learners, staff and guardians. A flag is true where that backend offers the control. */
export interface PeopleCapabilities {
  /** Delete a learner for good (the API archives only). */
  deleteLearner: boolean;
  /** Learner login IDs: the Login column and "Create logins"; password resets are a separate capability. */
  learnerLogins: boolean;
  /** "Invite guardians" from the selected learners (parents' sign-in accounts, made with a login ID and password). */
  inviteGuardians: boolean;
  /** API only: invite a guardian record to sign in (one invitation per guardian and learner, by e-mail or SMS), send it again, cancel it. */
  guardianInvitations: boolean;
  /** API only: invite a staff member to sign in by e-mail, and issue a one-time password-reset link for a staff member who has a sign-in. */
  staffSignIn: boolean;
  /**
   * API only: the "Sign-in invitations" page (admin/sign-in-invitations, a school administrator): who has not been invited or has not signed in, and
   * invitations or learner logins for everyone not yet invited, a batch at a time. It exists for the move from Supabase, whose passwords cannot
   * be carried over, so every person is invited again. The page itself still asks the API what the person may do.
   */
  signInInvitations: boolean;
  /** The Guardian column (a placeholder on Supabase; guardians are read from a learner's own card on the API). */
  guardianColumn: boolean;
  /** Each learner's current-term fee status (Finance and Academics reads are required on the API). */
  learnerFees: boolean;
  /** Home address and bus route, health details, bio data and its approval requests, documents, early sign-outs, activities. */
  learnerHome: boolean;
  learnerHealth: boolean;
  bioData: boolean;
  learnerDocuments: boolean;
  /** A learner's early sign-outs. On the API this is limited to full administrators and Attendance area holders. */
  learnerEarlySignOuts: boolean;
  /** The learner's clubs and teams. On the API this is limited to full administrators and Activities area holders. */
  learnerActivities: boolean;
  /** A learner's behaviour entries on their record (the behaviour log: docs/web-on-api/behaviour.md). On for everyone now. */
  learnerBehaviour: boolean;
  /** Photos: uploading one, and an admin's review of a changed staff photo. */
  photos: boolean;
  /** Password reset requests and resets. */
  passwordResets: boolean;
  /** Staff as sign-in accounts: Add staff makes a login, Remove staff deletes it, admin access, a login column. */
  staffAccounts: boolean;
  /** The subjects a teacher teaches. */
  staffSubjects: boolean;
  /** Calling a member of staff from the app. */
  staffCalls: boolean;
  /** API only: staff are directory records that can be archived and restored (an Archived view on the Staff tab). */
  staffArchive: boolean;
  /** API only: add a guardian's contact details to a learner. */
  guardianContactForm: boolean;
  /** Import learners from a spreadsheet as a holder of the People area (on the API only a full administrator may). */
  importByAreaHolders: boolean;
  /** API only: a learner can be added with no class yet (placing one needs the Academics area, which People alone does not give). */
  learnerWithoutClass: boolean;
  /** Take a learner out of their current class ("Unassigned"): the API archives the active membership and allows a later return. */
  unassignClass: boolean;
}

const PEOPLE_ON_SUPABASE: PeopleCapabilities = {
  deleteLearner: true, learnerLogins: true, inviteGuardians: true, guardianInvitations: false, staffSignIn: false, signInInvitations: false, guardianColumn: true, learnerFees: true,
  learnerHome: true, learnerHealth: true, bioData: true, learnerDocuments: true, learnerEarlySignOuts: true, learnerActivities: true, learnerBehaviour: true,
  photos: true, passwordResets: true, staffAccounts: true, staffSubjects: true, staffCalls: true, staffArchive: false, guardianContactForm: false,
  importByAreaHolders: true, learnerWithoutClass: false, unassignClass: true,
};

const PEOPLE_ON_API: PeopleCapabilities = {
  deleteLearner: false, learnerLogins: true, inviteGuardians: false, guardianInvitations: true, staffSignIn: true, signInInvitations: true, guardianColumn: false, learnerFees: true,
  learnerHome: true, learnerHealth: true, bioData: true, learnerDocuments: true, learnerEarlySignOuts: true, learnerActivities: true, learnerBehaviour: true,
  photos: true, passwordResets: false, staffAccounts: false, staffSubjects: true, staffCalls: false, staffArchive: true, guardianContactForm: true,
  importByAreaHolders: false, learnerWithoutClass: true, unassignClass: true,
};

export function peopleCapabilities(): PeopleCapabilities {
  return onApi() ? PEOPLE_ON_API : PEOPLE_ON_SUPABASE;
}

/** The announcements composer screen (admin/announcements). */
export interface AnnouncementsCapabilities {
  /**
   * The headcount beside each audience, "Reaches N people" before sending and "Sent to N people" after. On the API (W2.18) it is the
   * number of accounts that would see the announcement (`GET .../announcements/reach`), not of people. The SMS cost preview is
   * `smsAndEmail`.
   */
  reachCounts: boolean;
  /**
   * "Parents / Learners / Both" for a class or a year group. The API's audience rule does not read it: an announcement to a class
   * reaches its parents, its learners and its teachers alike, so the API build does not offer the choice.
   */
  recipientsChoice: boolean;
  /** Attaching files to an announcement (waits on API file storage, A5 / FIG-1873). */
  attachments: boolean;
  /** Requiring guardian signatures on announcement attachments and showing signature status (waits on C12 / FIG-1880). */
  signatures: boolean;
  /** AI writing helper (calls a Supabase edge function). */
  aiHelper: boolean;
  /** SMS and email delivery channels (deferred on the API until B8 / FIG-1876). */
  smsAndEmail: boolean;
}

const ALL_ANNOUNCEMENTS: AnnouncementsCapabilities = {
  reachCounts: true, recipientsChoice: true, attachments: true, signatures: true, aiHelper: true, smsAndEmail: true,
};

const API_ANNOUNCEMENTS: AnnouncementsCapabilities = {
  reachCounts: true, recipientsChoice: false, attachments: true, signatures: false, aiHelper: false, smsAndEmail: false,
};

export function announcementsCapabilities(): AnnouncementsCapabilities {
  return onApi() ? API_ANNOUNCEMENTS : ALL_ANNOUNCEMENTS;
}

/** The admin Fees screen (admin/fees): fee items, billing runs, recording payments, and reviewing proofs. */
export interface FeesCapabilities {
  /** Signing term invoices and viewing signed term receipts (waits on C12 / FIG-1880). */
  invoiceSignatures: boolean;
  /** Opening uploaded proof files from object storage (API proofs carry file metadata only until A5 / FIG-1873). */
  proofFiles: boolean;
  /**
   * API only: the "Connect M-Pesa" screen (admin/mpesa), where the school's finance administrator enters the school's OWN paybill and Daraja keys
   * (apps/api migration 176). Supabase has one platform-wide Daraja setup and no such screen.
   */
  mpesaConnection: boolean;
}

const FEES_ON_SUPABASE: FeesCapabilities = { invoiceSignatures: true, proofFiles: true, mpesaConnection: false };
const FEES_ON_API: FeesCapabilities = { invoiceSignatures: false, proofFiles: true, mpesaConnection: true };

export function feesCapabilities(): FeesCapabilities {
  return onApi() ? FEES_ON_API : FEES_ON_SUPABASE;
}

/** The account pages (admin/account, teacher/account; later staff/account and parent/settings). */
export interface AccountCapabilities {
  /** Change your own name, phone and second phone (the API has no endpoint for it). */
  editProfile: boolean;
  /** Upload your own photo (waits on file storage, A5 / FIG-1873). */
  photo: boolean;
  /** Voice and video calls from the account page (not on the API: C13). */
  calls: boolean;
  /** API only: change the password (asking for the current one) and manage two-step verification on the account page. */
  security: boolean;
  /** API only: real choices for how the school reaches you, saved on the server. */
  notificationChoices: boolean;
  /** API only: permanently deactivate and scrub your own login identity (`POST /v1/auth/me/delete`, FIG-1877). */
  deleteOwnAccount: boolean;
}

const ACCOUNT_ON_SUPABASE: AccountCapabilities = { editProfile: true, photo: true, calls: true, security: false, notificationChoices: false, deleteOwnAccount: false };
const ACCOUNT_ON_API: AccountCapabilities = { editProfile: true, photo: true, calls: false, security: true, notificationChoices: true, deleteOwnAccount: true };

export function accountCapabilities(): AccountCapabilities {
  return onApi() ? ACCOUNT_ON_API : ACCOUNT_ON_SUPABASE;
}

/** The Access & roles screen (admin/access). */
export interface AccessCapabilities {
  /** The school's own named roles ("Exams officer"): the API has no write path for them, so only areas given one by one exist. */
  schoolRoles: boolean;
  /** API only: who holds which admin areas, edited per person (needs `GET /v1/rbac/staff-areas`). */
  perPersonAreas: boolean;
}

const ACCESS_ON_SUPABASE: AccessCapabilities = { schoolRoles: true, perPersonAreas: false };
const ACCESS_ON_API: AccessCapabilities = { schoolRoles: false, perPersonAreas: true };

export function accessCapabilities(): AccessCapabilities {
  return onApi() ? ACCESS_ON_API : ACCESS_ON_SUPABASE;
}

/** The Leave screens (admin/leave, teacher/leave). */
export interface LeaveCapabilities {
  /** Figbloom HR leave handoff ("Leave to approve" and HR-backed applications; blocked on C13). */
  hrLeave: boolean;
  /** Submitting a leave request without a reason (the API requires at least 3 characters). */
  optionalReason: boolean;
}

const LEAVE_ON_SUPABASE: LeaveCapabilities = { hrLeave: true, optionalReason: true };
const LEAVE_ON_API: LeaveCapabilities = { hrLeave: false, optionalReason: false };

export function leaveCapabilities(): LeaveCapabilities {
  return onApi() ? LEAVE_ON_API : LEAVE_ON_SUPABASE;
}

/** The Report cards screens (admin/report-cards, teacher/report-cards). */
export interface ReportCardsCapabilities {
  /**
   * Choose which exams count and set the optional sections: position, attendance, fees and the next-term date. On the API build
   * (W2.9, apps/api/docs/REPORT-CARDS-OPTIONS.md) `POST /report-cards` takes `assessment_ids` and `options`; an exam there is every
   * published assessment of the class that shares a title.
   */
  selectExamsAndOptions: boolean;
  /** The "Clubs and achievements" option. Not on the API build: `POST /report-cards` refuses `show_activities` until the API has events and achievements (W2.22). */
  activitiesOption: boolean;
  /** Draft, send-to-families, and withdraw workflow (POST /report-cards publishes immediately with no draft or withdraw endpoint; W2.10 is the draft design). */
  draftWorkflow: boolean;
  /**
   * Per-learner class teacher and principal comments. On the API build (W2.9) they are kept per school, term, class and learner
   * (`GET`/`PUT /report-card-comments`) and copied onto the card when it is published; the class teacher writes the class teacher's text only.
   */
  comments: boolean;
  /** Signing report cards and printing signatures on PDFs (waits on C12 / FIG-1880). */
  signatures: boolean;
  /** Bloom AI comment drafting (calls a Supabase edge function). */
  aiComments: boolean;
  /** Clearing a competency rating back to unrated (`DELETE /competency-ratings/{id}`, W1.10c: the row is kept and marked cleared). */
  clearCompetencyRating: boolean;
}

const REPORT_CARDS_ON_SUPABASE: ReportCardsCapabilities = {
  selectExamsAndOptions: true, activitiesOption: true, draftWorkflow: true, comments: true, signatures: true, aiComments: true, clearCompetencyRating: true,
};

const REPORT_CARDS_ON_API: ReportCardsCapabilities = {
  selectExamsAndOptions: true, activitiesOption: false, draftWorkflow: true, comments: true, signatures: false, aiComments: false, clearCompetencyRating: true,
};

export function reportCardsCapabilities(): ReportCardsCapabilities {
  return onApi() ? REPORT_CARDS_ON_API : REPORT_CARDS_ON_SUPABASE;
}

/** The timetable screens: teacher/timetable, and the Timetable window of a class on admin/classes. */
export interface TimetableCapabilities {
  /** API only: a class's periods listed, with an "Add a period" form. */
  classPeriods: boolean;
  /** The "Live classes" panel on a teacher's timetable (calls are not in the API). */
  liveClasses: boolean;
  /** "Needs cover" and "Covered by" on a teacher's timetable: leave worked out against the week (the API's attendance cover is by class and day, not by period). */
  coverageFlags: boolean;
}

const TIMETABLE_ON_SUPABASE: TimetableCapabilities = { classPeriods: false, liveClasses: true, coverageFlags: true };
const TIMETABLE_ON_API: TimetableCapabilities = { classPeriods: true, liveClasses: false, coverageFlags: true };

export function timetableCapabilities(): TimetableCapabilities {
  return onApi() ? TIMETABLE_ON_API : TIMETABLE_ON_SUPABASE;
}

/** The higher-education screens: admin/courses and teacher/sections. */
export interface CoursesCapabilities {
  /** A course's department (`he_courses.department`, migration 132). */
  courseDepartment: boolean;
  /** Naming a section's instructor (a staff record; `PATCH /he-sections/{id}`, migration 107). */
  sectionInstructor: boolean;
  /** A section's room and capacity (migration 132). Capacity is shown as "enrolled / capacity" and is not enforced on enrolment. */
  sectionRoomAndCapacity: boolean;
  /** A section's weekly schedule (the Schedule window): `he_section_meetings` on the API, the week grid on Supabase. */
  sectionSchedule: boolean;
  /**
   * The Schedule window edits one meeting at a time (add, edit, archive; each has an end time and the API refuses an overlap)
   * instead of saving a whole week. True on the API build only: the Supabase week grid (`TimetableEditor`) stays there.
   */
  sectionMeetings: boolean;
  /** Dropping a student from a section (`POST /he-enrolments/{id}/withdraw`, migration 132). */
  dropEnrolment: boolean;
  /**
   * A drop is final: the learner cannot be put back or enrolled in that section again (finding he-3). False on Supabase, where a
   * dropped learner can be enrolled again.
   */
  dropIsFinal: boolean;
  /** "My sections" for a lecturer (`GET /me/teaching/he-sections`, which needs the instructor of a section). */
  mySections: boolean;
}

const COURSES_ON_SUPABASE: CoursesCapabilities = {
  courseDepartment: true, sectionInstructor: true, sectionRoomAndCapacity: true, sectionSchedule: true, sectionMeetings: false,
  dropEnrolment: true, dropIsFinal: false, mySections: true,
};
const COURSES_ON_API: CoursesCapabilities = {
  courseDepartment: true, sectionInstructor: true, sectionRoomAndCapacity: true, sectionSchedule: true, sectionMeetings: true,
  dropEnrolment: true, dropIsFinal: true, mySections: true,
};

export function coursesCapabilities(): CoursesCapabilities {
  return onApi() ? COURSES_ON_API : COURSES_ON_SUPABASE;
}

/** The admin Inventory screen (admin/inventory). */
export interface InventoryCapabilities {
  /**
   * Editing an existing inventory item: its name, category, tag, condition, place, purchase date, cost and notes, and a stock line's
   * unit, consumable flag and reorder level (`PATCH /inventory/items/{itemId}`, apps/api/docs/INVENTORY-STOCK.md "Item edits").
   * A written-off item cannot be edited until it is put back. On the API an edit never changes the count or the tracking type (the
   * screen shows both read-only; a count moves with Receive and Stock-take, which are stock movements).
   */
  editItem: boolean;
  /**
   * Putting a written-off item back on the register (`POST /inventory/items/{itemId}/unretire`). `GET /inventory/items` still lists
   * active items only, so on the API a written-off item leaves the register list: its window stays open after Write off, to put it
   * back, and it can be opened later only by its `?item=` link.
   */
  unretireItem: boolean;
  /** Purchase date, unit cost (whole cents) and item notes: the API takes and returns all three since W1.6. */
  itemCostAndNotes: boolean;
  /** Closed-issue history tab and Lost counter: `GET /inventory/issues?status=all` since W1.7 (apps/api/docs/INVENTORY-ISSUES-FEES.md). */
  issueHistory: boolean;
  /** Adding a note when issuing an item: `POST /inventory/issues` takes one (up to 1,000 characters) since W1.7; closing an issue replaces it when it sends a note. */
  issueNote: boolean;
  /**
   * Charging a learner's fees for lost or damaged items: `POST /finance/invoices/{id}/charges` takes the hand-out since W1.7. On the API
   * it also needs the Fees area (`resource.finance.read` and `.administer`): the screens use `canChargeToFees()` to offer the button
   * and the "billed" figures only to a person who has both.
   */
  chargeToFees: boolean;
  /**
   * Consumables, stock in and out (received, used, wasted, adjusted), the unit and reorder level when an item is added, the
   * "Stock & kitchen" tab and its reports (`/inventory/movements`, `/stock-levels`, `/reports/*`: apps/api/docs/INVENTORY-STOCK.md).
   */
  stockMovements: boolean;
  /** The AI briefing on the flags ("AI insights"): the `stock_insights` task is not in the API's Bloom contract (INVENTORY-STOCK.md, "stock_insights"). */
  stockInsights: boolean;
  /**
   * Medicine given in the sick bay coming off a Medical stock line by itself, and counting as use in the reports. On the API (W2.3) a
   * medicine given from a stock line posts a real "used" movement, so the reports count it once; only medicine given without picking
   * a stock line, and other use, is recorded by hand (INVENTORY-STOCK.md, "What differs", 3).
   */
  sickBayUsesStock: boolean;
  /**
   * The most days one report request may cover (ledger, usage, spend, cost per meal: 400; flags: 366), or null for no limit. The
   * screens' periods fit; a term longer than this is cut to its last days.
   */
  reportMaxDays: number | null;
  /**
   * The current term's dates (for the "This term" period) are read from `GET /academic-terms`, which needs the Academics area (or
   * teaching a class): a person with only Inventory is refused, so "This term" is left out when the dates are not known. On Supabase
   * a member of staff reads them, and the period is always offered.
   */
  termDatesNeedAcademics: boolean;
}

const INVENTORY_ON_SUPABASE: InventoryCapabilities = {
  editItem: true,
  unretireItem: true,
  itemCostAndNotes: true,
  issueHistory: true,
  issueNote: true,
  chargeToFees: true,
  stockMovements: true,
  stockInsights: true,
  sickBayUsesStock: true,
  reportMaxDays: null,
  termDatesNeedAcademics: false,
};

const INVENTORY_ON_API: InventoryCapabilities = {
  editItem: true,
  unretireItem: true,
  itemCostAndNotes: true,
  issueHistory: true,
  issueNote: true,
  chargeToFees: true,
  stockMovements: true,
  stockInsights: false,
  sickBayUsesStock: true,
  reportMaxDays: 366,
  termDatesNeedAcademics: true,
};

export function inventoryCapabilities(): InventoryCapabilities {
  return onApi() ? INVENTORY_ON_API : INVENTORY_ON_SUPABASE;
}

/**
 * Whether the signed-in person may read their own issued items (`teacher/items`, `staff/items`).
 * On `apps/api`, `GET /inventory/issues` requires `resource.inventory.read`, held by school admins
 * and holders of the Inventory area (finding 13 / `staff-1`).
 */
export function canReadMyItems(adminAreas: readonly string[], role?: string): boolean {
  return !onApi() || role === "school_admin" || adminAreas.includes("inventory");
}

/** The chat screens (admin/chats, teacher/chats, staff/chats and the parent and learner ones that share them). */
export interface ChatCapabilities {
  /** Sending and opening files in a chat (waits on API file storage, A5 / FIG-1873; chat messages are text only). */
  attachments: boolean;
  /** Voice and video calls from a chat, and the school's call log (not in the API contract, C13). */
  calls: boolean;
  /** The office reading every chat in the school (the API shows a person only the chats they are in). */
  oversight: boolean;
  /** Unread counts: the menu badge, a bold name, the count on a chat (the API's chat list gives `unread_count` since W1.10e). */
  unreadCounts: boolean;
}

const CHAT_ON_SUPABASE: ChatCapabilities = { attachments: true, calls: true, oversight: true, unreadCounts: true };
const CHAT_ON_API: ChatCapabilities = { attachments: true, calls: false, oversight: false, unreadCounts: true };

export function chatCapabilities(): ChatCapabilities {
  return onApi() ? CHAT_ON_API : CHAT_ON_SUPABASE;
}

/** The notices inbox (teacher/notices, staff/notices). */
export interface NoticesCapabilities {
  /** Which notices a person has opened: the orange dot, the bold subject and the menu badge (the API inbox says: `read_at`). */
  readState: boolean;
}

export function noticesCapabilities(): NoticesCapabilities {
  return { readState: true };
}

/**
 * Whether a teacher may send a message to one of their classes (teacher/messages). On Supabase every teacher may. On the
 * API a notice is written by whoever holds `resource.announcement.write`: the school office and anyone with the
 * Communication area, not a teacher by being a teacher.
 */
export function canMessageClasses(adminAreas: readonly string[]): boolean {
  return !onApi() || adminAreas.includes("communication");
}

/** Exams and marks: the admin Exams page, the teacher Gradebook, Performance and Reports. */
export interface GradesCapabilities {
  /** Rename an exam. On the API build every paper of the exam is renamed, one `PATCH /assessments/{id}` each (W1.5, migration 129). */
  renameExam: boolean;
  /**
   * Remove an exam. Supabase deletes it (refused once any mark is entered). On the API build the control is "Archive" (owner
   * decision N10): `POST /assessments/{id}/archive` on every paper keeps the marks and published report cards, takes the exam off the
   * lists and families' results, and refuses new marks. There is no DELETE and no restore (W1.5).
   */
  deleteExam: boolean;
  /** "Marks entered" on each exam of the Exams page. On the API build it is the sum of the papers' `marks_entered` (W1.5). */
  examMarkCounts: boolean;
  /** Take published marks back to draft (on the API a publication is final). */
  withdrawResults: boolean;
  /** Change a mark after it was published: inline on Supabase; as a recorded correction on the API. */
  editPublishedMarks: boolean;
  /** API only: replace a published mark through the append-only correction endpoint, with a reason and Academics write access. */
  recordPublishedMarkCorrections: boolean;
  /** The CBE strand gradebook (on the API a subject's learning area is its `learning_area_id`; no screen links a subject to one yet, so until one does the gradebook says "not linked"). */
  cbeGradebook: boolean;
  /** The higher-education gradebook (a section's assessments and marks; the API has one final grade per enrolment). */
  gpaGradebook: boolean;
  /** The CBE rubric charts and band tables of Performance and Reports. */
  cbeReports: boolean;
  /** API only: an exam is made of one paper per class and subject, each with its own status; the Exams page lists them and publishes them. */
  examPapers: boolean;
  /** API only: a mark may have decimals (the exam's `max_score` is a number, up to 10,000). */
  fractionalMarks: boolean;
}

const GRADES_ON_SUPABASE: GradesCapabilities = {
  renameExam: true, deleteExam: true, examMarkCounts: true, withdrawResults: true, editPublishedMarks: true,
  recordPublishedMarkCorrections: false,
  cbeGradebook: true, gpaGradebook: true, cbeReports: true, examPapers: false, fractionalMarks: false,
};

const GRADES_ON_API: GradesCapabilities = {
  renameExam: true, deleteExam: true, examMarkCounts: true, withdrawResults: false, editPublishedMarks: true,
  recordPublishedMarkCorrections: true,
  cbeGradebook: true, gpaGradebook: true, cbeReports: true, examPapers: true, fractionalMarks: true,
};

export function gradesCapabilities(): GradesCapabilities {
  return onApi() ? GRADES_ON_API : GRADES_ON_SUPABASE;
}

/**
 * What the signed-in person may do with grades on this backend, from what the API lets them read (a plain teacher reads far less
 * than a school admin). On Supabase everyone may do everything the screens offer.
 */
export interface GradesAccess {
  /** The Gradebook needs the school's terms, subjects, learners and the class's assessments. */
  gradebook: boolean;
  /** Said to the person when `gradebook` is false. */
  gradebookReason: string | null;
  /** Publish and close an exam's papers (the API holds this to the Academics area). */
  publish: boolean;
}

export const FULL_GRADES_ACCESS: GradesAccess = { gradebook: true, gradebookReason: null, publish: true };

/** The parent pages (parent/*): what a parent can do on this backend. A flag is true where that backend offers the control. */
export interface ParentCapabilities {
  /** Messages from the school: Home's "From the school" card and the Inbox (the notices read is not wired into the parent pages yet). */
  inbox: boolean;
  /**
   * Mark a child's homework done, see which work is done and by whom. On the API (W2.1, `PUT .../homework/{id}/done`) a parent may mark
   * work only for a learner in a young class: the screen asks the server for that per child (`parentMarksDone`).
   */
  homeworkDone: boolean;
  /** Worksheets and videos a teacher attached to homework (file storage, A5 / FIG-1873). */
  homeworkFiles: boolean;
  /** Opening a learning material's file (file storage, A5 / FIG-1873: the API holds the title and note only). */
  materialFiles: boolean;
  /** The live-class banner on Home (online classes are not on the API: C13). */
  liveClasses: boolean;
  /** Documents to sign: Home's "to sign" list, invoice and receipt signatures (C12 / FIG-1880). */
  signatures: boolean;
  /** "Call the school" on Home (voice and video are not on the API: C13). */
  calls: boolean;
  /** The child's bio data, health details and home address on Home (the family read has none of them, and no way to change them). */
  childProfile: boolean;
  /** Published results over time from the family-scoped results read (up to 500 rows across terms). */
  progressOverTime: boolean;
  /** Online exam papers and tests under Results (not in the family read). */
  examPapers: boolean;
  /** Missed or excused papers under an exam (W2.14: `absence` on the family results read; never counted as 0). */
  examAbsences: boolean;
  /** Download a report card as a PDF (the family read gives a summary, not the subject rows). */
  reportCardPdf: boolean;
  /** API only: report cards shown as a summary list. */
  familyReportCards: boolean;
  /** Fixtures, trips and awards under Sports & activities (the family read has clubs and teams only). */
  activityEvents: boolean;
  /** Ask the nurse to give a medicine, and withdraw a request (parents have no such write on the API). */
  medicationRequests: boolean;
  /** Notices from the sick bay: what the school told the family about a visit (written by the API since W2.4; the Health page, the badge). */
  sickBayNotices: boolean;
  /** API only: the health details on file and the medicines waiting for a guardian's consent. */
  medicationConsent: boolean;
  /** The guardian's own transport notifications and mark-read action. */
  busUpdates: boolean;
  /** Send a payment proof. On the API it is the pasted confirmation message only (`POST .../finance/proofs`; W2.20). */
  paymentProofSubmit: boolean;
  /** A photo or PDF of the slip with a proof: needs object storage that is not set up (A5 / F2). Off on the API build: the form offers paste-only. */
  paymentProofFiles: boolean;
  /**
   * Online M-Pesa: a prompt sent to the family's phone. True where the backend can send one. On the API build it is decided PER SCHOOL as well: the school must have
   * connected its own paybill and tested it (apps/api migration 176), which a screen reads with `fetchMpesaPromptAvailable`; until that says yes the "Pay with M-Pesa"
   * button reads "How to pay", is not the main button, and opens the school's own paybill, till and bank details (`mpesaPromptStart` is the starting answer).
   */
  mpesaPrompt: boolean;
  /** The school's own paybill, till and bank details under "How to pay" (W2.20: read from the school record, GET /v1/tenants/{tenantId}, which every member of the school may read). */
  schoolPaymentDetails: boolean;
  /** Reset a child's learner login password from the parent's account page (learners have no sign-in accounts on the API yet: A4). */
  childLogins: boolean;
  /** API only: the Timetable page (`parent/timetable`, the child's newest published timetable). The Supabase build has no such page, so its menu leaves the entry out. */
  timetablePage: boolean;
}

const PARENT_ON_SUPABASE: ParentCapabilities = {
  inbox: true, homeworkDone: true, homeworkFiles: true, materialFiles: true, liveClasses: true, signatures: true, calls: true, childProfile: true,
  progressOverTime: true, examPapers: true, examAbsences: true, reportCardPdf: true, familyReportCards: false, activityEvents: true,
  medicationRequests: true, sickBayNotices: true, medicationConsent: false, busUpdates: true, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, schoolPaymentDetails: true,
  childLogins: true, timetablePage: false,
};

const PARENT_ON_API: ParentCapabilities = {
  inbox: true, homeworkDone: true, homeworkFiles: true, materialFiles: true, liveClasses: false, signatures: false, calls: false, childProfile: true,
  progressOverTime: true, examPapers: true, examAbsences: true, reportCardPdf: true, familyReportCards: true, activityEvents: true,
  medicationRequests: false, sickBayNotices: true, medicationConsent: true, busUpdates: true, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, schoolPaymentDetails: true,
  childLogins: false, timetablePage: true,
};

export function parentCapabilities(): ParentCapabilities {
  return onApi() ? PARENT_ON_API : PARENT_ON_SUPABASE;
}

/** Sports and co-curricular activities (admin/activities and teacher/activities). */
export interface ActivitiesCapabilities {
  /** Edit, close or reopen an activity (PATCH /activities/{activityId}, W1.4). */
  editActivity: boolean;
  /** Delete an activity. On the API this archives it (DELETE /activities/{activityId}, owner decision N10): the control says Archive. */
  deleteActivity: boolean;
  /** List an activity's patrons and take one away (GET and DELETE /activities/{activityId}/patrons, W1.4). */
  listPatrons: boolean;
  /** Change a member's role after they are added (PATCH /activities/{activityId}/members/{learnerId}, W1.4). */
  editMemberRole: boolean;
  /** Remove a member from an activity (DELETE /activities/{activityId}/members/{learnerId}, W1.4). */
  removeMember: boolean;
  /** Fixtures, competitions, trips, performances, participants, results and telling families (no /activity-events endpoints yet: slice W2.22). */
  events: boolean;
}

const ACTIVITIES_ON_SUPABASE: ActivitiesCapabilities = {
  editActivity: true, deleteActivity: true, listPatrons: true, editMemberRole: true, removeMember: true, events: true,
};

const ACTIVITIES_ON_API: ActivitiesCapabilities = {
  editActivity: true, deleteActivity: true, listPatrons: true, editMemberRole: true, removeMember: true, events: true,
};

export function activitiesCapabilities(): ActivitiesCapabilities {
  return onApi() ? ACTIVITIES_ON_API : ACTIVITIES_ON_SUPABASE;
}

/** The sick bay and medical screen (admin/medical). */
export interface MedicalCapabilities {
  /** List visits in a date range, including discharged visits (`GET /health/sick-bay/visits`, W2.2; the board returns open visits only). */
  visitHistory: boolean;
  /**
   * Changing a visit that has already left the sick bay needs a reason (`correction_reason`), asked for in the visit window. True on
   * the API build only; on Supabase a visit can be edited without one.
   */
  closedVisitNeedsReason: boolean;
  /**
   * Changing the time a learner came in needs a reason (`correction_reason`), even for a visit still in the sick bay: the API keeps the
   * old and the new time in the visit's correction history (W2.3). True on the API build only; on Supabase the time is just edited.
   */
  timeInNeedsReason: boolean;
  /** Set a visit's time in when logging it, or correct it later (W2.3 on the API; with a reason, see `timeInNeedsReason`). */
  editVisitTimeIn: boolean;
  /**
   * Log medicine given at a visit, optionally off a Medical stock line (`POST .../visits/{id}/medications`, `GET .../medical-stock`; W2.3).
   * On the API build only a visit still in the sick bay takes medicine: a discharged visit is final.
   */
  visitMedications: boolean;
  /** Mark a learner excused or absent in that day's register from a visit (`POST .../visits/{id}/attendance`, W2.3). */
  markVisitAttendance: boolean;
  /**
   * School-wide medication round, schedules, doses and overdue banner. The API has the school-wide lists now (W2.2, administrators
   * only), but the screen is the Supabase flow (it adds and stops schedules itself); it waits on the owner's decision on the flow.
   */
  medicationRound: boolean;
  /**
   * School-wide pending guardian medication requests list and review. On Supabase the family asks and the nurse approves; on the API
   * the school asks, the family consents and the office approves, so this waits on the owner's decision on the flow.
   */
  medicationRequests: boolean;
  /** The Reports tab: the visit numbers on the API (`GET /health/sick-bay/visits`, W2.2), plus medication compliance where `medicationCompliance` is true. */
  reports: boolean;
  /**
   * The medication compliance report and the "Doses given" figure (due and given, from the schedules and the dose records). Not built
   * on the API lists yet: they are read by school administrators only (`resource.medication.read`), not the Medical area.
   */
  medicationCompliance: boolean;
  /**
   * Whether sick-bay notices are emitted to guardians: on the API (W2.4) a visit's outcome that is set or changes tells the learner's
   * guardians who have an account (in the app, and a push), under the school's setting. A guardian with no account is not told.
   */
  guardianNoticesEmitted: boolean;
  /** Whether opening a learner's medical record is written to the audit trail (on the API the server records the profile and dose-record reads). */
  recordOpenAudited: boolean;
  /**
   * Whether the school's own audit log lists those reads. Supabase: yes. API: no, the server records them but hides `viewed` events from
   * the school's log by design, so the record window must not promise the school can see them (apps/api/docs/SICK-BAY-NOTICES.md).
   */
  recordOpenAuditVisibleToSchool: boolean;
}

const MEDICAL_ON_SUPABASE: MedicalCapabilities = {
  visitHistory: true, closedVisitNeedsReason: false, timeInNeedsReason: false, editVisitTimeIn: true, visitMedications: true, markVisitAttendance: true,
  medicationRound: true, medicationRequests: true, reports: true, medicationCompliance: true, guardianNoticesEmitted: true, recordOpenAudited: true,
  recordOpenAuditVisibleToSchool: true,
};

const MEDICAL_ON_API: MedicalCapabilities = {
  visitHistory: true, closedVisitNeedsReason: true, timeInNeedsReason: true, editVisitTimeIn: true, visitMedications: true, markVisitAttendance: true,
  medicationRound: true, medicationRequests: false, reports: true, medicationCompliance: true, guardianNoticesEmitted: true, recordOpenAudited: true,
  recordOpenAuditVisibleToSchool: false,
};

export function medicalCapabilities(): MedicalCapabilities {
  return onApi() ? MEDICAL_ON_API : MEDICAL_ON_SUPABASE;
}

/**
 * What the signed-in person may read on the sick bay screen, from the permissions the API gives them. The Medical area opens the
 * board and the visits, but not the learners' names or their health records: names need `resource.learner.read` (the People area)
 * and health records need `resource.medication.read` (school administrators only). On Supabase everyone with the page may read both.
 */
export interface MedicalAccess {
  /** Learners' names (the board, the learner box). */
  learners: boolean;
  /** Allergies, conditions and medication records. */
  healthRecords: boolean;
}

export const FULL_MEDICAL_ACCESS: MedicalAccess = { learners: true, healthRecords: true };

export const MEDICAL_LEARNERS_HIDDEN =
  "The new system does not let you read the school's learners with the access you have, so names are not shown on the board and you cannot search for a learner. Ask the school office to give you the People area as well.";
export const MEDICAL_HEALTH_HIDDEN =
  "Allergies, conditions and medication are not shown: the new system keeps health records to school administrators. Ask the learner before you give anything.";

/** The sentences the sick bay says when part of the screen is empty because of access (none when nothing is held back). */
export function medicalAccessNotes(access: MedicalAccess): string[] {
  const notes: string[] = [];
  if (!access.learners) notes.push(MEDICAL_LEARNERS_HIDDEN);
  if (!access.healthRecords) notes.push(MEDICAL_HEALTH_HIDDEN);
  return notes;
}

/** AI and Bloom screens: School assistant, Bloom study helper, and Bloom chat. */
export interface AiCapabilities {
  /** Saved Bloom chat history (list, open, rename, delete chats; apps/api has no chat persistence yet). */
  savedChats: boolean;
  /** Web search toggle and web citations in Bloom chat (not in the bloom-school/1 contract). */
  webSearch: boolean;
  /** Attaching files from Google Drive to Bloom chat questions (bloom-school/1 takes text prompts only). */
  chatAttachments: boolean;
  /** Maximum characters in one Bloom prompt (4,000 on bloom-school/1; 12,000 on Supabase). */
  promptMaxChars: number;
  /** Structured School assistant setup plans (creating classes, subjects, terms, exams, fees; bloom-school/1 has tools: []). */
  guideSetupPlans: boolean;
  /** Structured AI drafting (lesson plans, paper import, report comments, questions, homework, message drafting/translation; C13). */
  aiDrafting: boolean;
  /** Per-learner monthly question and token usage counts on the Study helper roster (not tracked by the API yet). */
  studyHelperUsage: boolean;
  /** The whole chat goes in one prompt (apps/api takes one prompt, not a list of turns), so Bloom reads only the newest part of a long chat. */
  chatInOnePrompt: boolean;
  /** A switch in School settings that turns Bloom on or off for the school (on apps/api Bloom is on once the school has study helper settings, and has no switch). */
  schoolSwitch: boolean;
}

const AI_ON_SUPABASE: AiCapabilities = {
  savedChats: true,
  webSearch: true,
  chatAttachments: true,
  promptMaxChars: 12_000,
  guideSetupPlans: true,
  aiDrafting: true,
  studyHelperUsage: true,
  chatInOnePrompt: false,
  schoolSwitch: true,
};

const AI_ON_API: AiCapabilities = {
  savedChats: true,
  webSearch: false,
  chatAttachments: false,
  promptMaxChars: 4_000,
  guideSetupPlans: false,
  aiDrafting: false,
  studyHelperUsage: true,
  chatInOnePrompt: true,
  schoolSwitch: true,
};

export function aiCapabilities(): AiCapabilities {
  return onApi() ? AI_ON_API : AI_ON_SUPABASE;
}

/**
 * Buses, fleet and the driver's pages: admin/fleet, teacher/buses, driver, driver/profile. A flag is true where that backend
 * offers the control. The API can add a route and its stops but cannot list them, and it has no read of who drives which vehicle,
 * so most of what the maps and tables show about a route stays hidden (docs/WEB_ON_THE_NEW_API.md, "Buses, fleet and driver").
 */
export interface FleetCapabilities {
  /**
   * Reading a route's stops (`GET .../transport-routes/{routeId}/stops`, W2.5): the stops under the maps and on a trip's replay, the stop
   * names in the office's live list, "Next stop" on the driver's screen. Saving them is `routeStopEditor`.
   */
  routeStops: boolean;
  /**
   * The stop editor and "Rebuild stops from riders' homes": saving a route's whole ordered stop list. The API can add a stop and now
   * read them, but cannot change, remove or reorder one (`DELETE` is revoked on stops: riders point at them), so this stays off there.
   */
  routeStopEditor: boolean;
  /**
   * Who rides a route, with names and homes, and "Rebuild stops from riders' homes". The API lists a route's riders (W2.5) by id only,
   * and a learner has no home pin on it, so the panel stays off there.
   */
  routeRiders: boolean;
  /** Who drives which vehicle, as the office sees it: the Driver & route column, the Assigned count, "Currently ..." (`GET .../vehicle-assignments`, W2.5). */
  assignments: boolean;
  /** Speeding and off-route alerts raised by the server (the API raises none). */
  speedAlerts: boolean;
  /** API only: a driver's breakdown report (an "incident" on the trip) shown to the office as an alert. */
  tripIncidents: boolean;
  /** "Undo" on a child's "Dropped off" or "Not here" mark while the trip is in progress (`POST .../trips/{tripId}/events/{eventId}/undo`, W2.5). Needs a signal: an undo is not held offline. */
  undoRiderMark: boolean;
  /** A breakdown report tells the families of the children affected (on the API only the office is told, and tells families itself). */
  breakdownTellsFamilies: boolean;
  /** The driver's own screen follows the bus on the live feed (a driver may not read the fleet on the API; their phone's own position is used). */
  driverLiveFeed: boolean;
  /** Each trip's number of alerts in the trip history. */
  tripAlertCounts: boolean;
}

const FLEET_ON_SUPABASE: FleetCapabilities = {
  routeStops: true, routeStopEditor: true, routeRiders: true, assignments: true, speedAlerts: true, tripIncidents: false, undoRiderMark: true,
  breakdownTellsFamilies: true, driverLiveFeed: true, tripAlertCounts: true,
};

const FLEET_ON_API: FleetCapabilities = {
  routeStops: true, routeStopEditor: true, routeRiders: true, assignments: true, speedAlerts: true, tripIncidents: true, undoRiderMark: true,
  breakdownTellsFamilies: false, driverLiveFeed: false, tripAlertCounts: true,
};

export function fleetCapabilities(): FleetCapabilities {
  return onApi() ? FLEET_ON_API : FLEET_ON_SUPABASE;
}

/**
 * The organisation console (S11, apps/api/docs/ORG-CONSOLE.md). On the API an org admin reads their organisations, the
 * schools in them (name, address, status), the other org admins and their own audit events, and gives or takes away a
 * co-admin's access inside one school. The rest waits on an owner decision or on the platform console.
 */
export interface OrgCapabilities {
  /** Learners, attendance today and fees billed and collected per school (owner decision 4: which figures an org admin may see). */
  schoolFigures: boolean;
  /**
   * A school's kind (K-12 or higher-ed) in the Type column, the K-12 / Higher-ed filters and the school page's heading. The API
   * list carries the kind (W1.10a) but not the higher-ed subtype or the delivery mode, so those never show on the API build.
   */
  schoolKind: boolean;
  /** "Last updated" on the school page: the API's school list has no update time. */
  schoolUpdated: boolean;
  /** "Add school": on the API a school is provisioned by a platform super admin only. */
  addSchool: boolean;
  /** "Open for sign-in": on the API a school opens when its first administrator accepts the invitation. */
  openForSignIn: boolean;
  /** A school's own administrators on its page (a school-level read an org admin does not hold). */
  schoolAdmins: boolean;
  /** "Open school console": API entry requires delegated tenant.read and is limited to delegated admin areas. */
  openSchoolConsole: boolean;
  /** "Invite admin" (owner decision 1: who may add an org admin). */
  inviteOrgAdmin: boolean;
  /** "+ Create new organization" from the workspace switcher (no self-service organisations on the API). */
  createOrganization: boolean;
  /** Every console page view is logged and listed (Supabase). On the API the Audit log lists the person's own recorded actions. */
  pageViewLog: boolean;
  /** Give or take away a co-admin's access inside one school (API delegations; on Supabase an org admin already runs every school). */
  schoolAccess: boolean;
}

const ORG_ON_SUPABASE: OrgCapabilities = {
  schoolFigures: true, schoolKind: true, schoolUpdated: true, addSchool: true, openForSignIn: true, schoolAdmins: true, openSchoolConsole: true,
  inviteOrgAdmin: true, createOrganization: true, pageViewLog: true, schoolAccess: false,
};

const ORG_ON_API: OrgCapabilities = {
  schoolFigures: false, schoolKind: true, schoolUpdated: true, addSchool: false, openForSignIn: false, schoolAdmins: true, openSchoolConsole: true,
  inviteOrgAdmin: false, createOrganization: true, pageViewLog: false, schoolAccess: true,
};

export function orgCapabilities(): OrgCapabilities {
  return onApi() ? ORG_ON_API : ORG_ON_SUPABASE;
}

/** The admin home screens (admin: AdminDashboard and AreasHome). */
export interface DashboardCapabilities {
  /** "Waiting for your signature" banner on AdminDashboard (signatures wait on C12 / FIG-1880). */
  pendingSignatures: boolean;
  /** "Needs cover this week" card on AdminDashboard (per-period cover for approved leave has no API counterpart; finding 44). */
  periodCoverage: boolean;
}

const DASHBOARD_ON_SUPABASE: DashboardCapabilities = { pendingSignatures: true, periodCoverage: true };
const DASHBOARD_ON_API: DashboardCapabilities = { pendingSignatures: false, periodCoverage: true };

export function dashboardCapabilities(): DashboardCapabilities {
  return onApi() ? DASHBOARD_ON_API : DASHBOARD_ON_SUPABASE;
}

/** Online exam papers & tests (admin/papers, later teacher/exams). */
export interface ExamPapersCapabilities {
  /**
   * Read-only papers alongside online ones: the learner reads the paper and answers on paper. On the API build the paper is TYPED in
   * (`mode: "read"` with a `body`, migration 156, W2.12); a PDF needs file storage and stays off (`fileAttachments`). `mode` can be
   * switched until a learner starts the paper (409 after).
   */
  readMode: boolean;
  /**
   * Paper instructions, the open/close window, the time allowed and the paper kind (exam vs assessment). On the API build these are the
   * `instructions`, `opens_at`, `closes_at`, `duration_minutes` and `kind` fields of migration 156; the API enforces the window and the
   * time allowed on a learner's attempt (409 with a reason in `error.details[0].code`).
   */
  scheduling: boolean;
  /** Reference sheet / PDF file uploads on papers. Off on the API build: the API stores no file bytes (roadmap F3). */
  fileAttachments: boolean;
  /**
   * Linking a paper to a term exam ("Counts towards"). On the API build it is `assessment_id` (migration 156): a DRAFT exam of the paper's
   * class and subject in the current term.
   */
  examLink: boolean;
  /**
   * A new paper is a draft that learners cannot see until the office publishes it: the Status column and the Publish button
   * (`published_at` and `POST .../online-exam-papers/{paperId}/publish`, migration 110). Taking it back is `unpublishPaper`.
   */
  draftWorkflow: boolean;
  /**
   * Taking a published paper back to a draft. Hidden on the API build by design, not for a missing screen: the API has no
   * unpublish, because a learner may already have started the paper (`publishOnlinePaper` in `apps/api/src/modules/academics/
   * higherEd.ts`; "Online exams" in `apps/api/docs/STUDENT-ACCOUNTS.md`).
   */
  unpublishPaper: boolean;
  /**
   * Editing a saved paper. On the API build (`PATCH /online-exam-papers/{id}`, W1.3) that is the title, the total marks and a
   * replacement set of questions, never the class or subject. The total marks and the questions lock once a learner has started the
   * paper (409); the title stays editable. The API does not send a saved paper's questions to staff, so the editor cannot show the
   * current ones: it replaces them all or leaves them alone.
   */
  editPaper: boolean;
  /**
   * Removing a paper. On the API build the control is "Archive" (`POST /online-exam-papers/{id}/archive`, owner decision N10): the
   * row is kept, the paper leaves the school, teacher and learner lists, and it can no longer be published, changed or started
   * (a learner already part-way through can finish). It is allowed at any time, with or without attempts, and there is no restore.
   * Supabase still deletes, and only a paper nobody has started.
   */
  deletePaper: boolean;
  /** Short and long written questions with model answers (API accepts mcq and true_false only). */
  writtenQuestions: boolean;
  /** Viewing learner attempts/scripts, marking written answers, releasing results, extensions and excusals (no GET attempts endpoint). */
  scripts: boolean;
  /** Maximum characters per question prompt (1,000 on API vs 4,000 on Supabase). */
  promptMaxChars: number;
  /**
   * API only: the paper editor makes a paper in one call (`POST /online-exam-papers` carries the title, total marks and the
   * multiple-choice questions), then publishes it if asked (so it needs `draftWorkflow`). The Supabase editor saves a paper in
   * steps (details, typed text, file, questions) and can reopen it. Stays on after W1.3 because the API edits only the title, total
   * marks and questions: it still takes no instructions, window, duration or mode, so there is no full paper form to save in steps.
   * (Create is Save draft / Save and publish; opening a saved paper is the smaller edit form.)
   */
  oneStepCreate: boolean;
}

const EXAM_PAPERS_ON_SUPABASE: ExamPapersCapabilities = {
  readMode: true, scheduling: true, fileAttachments: true, examLink: true, draftWorkflow: true, unpublishPaper: true,
  editPaper: true, deletePaper: true, writtenQuestions: true, scripts: true, promptMaxChars: 4000, oneStepCreate: false,
};

const EXAM_PAPERS_ON_API: ExamPapersCapabilities = {
  readMode: true, scheduling: true, fileAttachments: true, examLink: true, draftWorkflow: true, unpublishPaper: false,
  editPaper: true, deletePaper: true, writtenQuestions: true, scripts: true, promptMaxChars: 1000, oneStepCreate: true,
};

export function examPapersCapabilities(): ExamPapersCapabilities {
  return onApi() ? EXAM_PAPERS_ON_API : EXAM_PAPERS_ON_SUPABASE;
}

/**
 * Whether the signed-in person may read and create online exam papers on `teacher/exams`. On the API build a school administrator and
 * a holder of the Academics area may for any class; a teacher may for the class and subject they are assigned to teach (the API
 * checks the assignment on every write, `apps/api/docs/TEACHER-READS.md` part 4; the page offers only their own classes and subjects).
 */
export function canManageExamPapers(adminAreas: readonly string[], role?: string): boolean {
  return !onApi() || role === "school_admin" || role === "teacher" || adminAreas.includes("academics");
}

/** Learning materials (admin/materials and teacher/materials). */
export interface MaterialsCapabilities {
  /**
   * Uploading files to object storage or attaching external links.
   */
  filesAndLinks: boolean;
  /** Attaching external HTTPS links (YouTube, Vimeo, Google Drive, web pages) to learning materials. */
  links: boolean;
  /**
   * Draft / publish / unpublish workflow. On the API build a new material is a draft (migration 127) and families read only
   * published rows, so the screens offer Save draft, Save and publish, and Publish / Unpublish
   * (`POST /learning-materials/{id}/publish` and `/unpublish`).
   */
  draftWorkflow: boolean;
  /** Editing a material's title, description, class and subject after creation (`PATCH /learning-materials/{id}`). */
  editMaterial: boolean;
  /**
   * Removing a material. On the API build the control is "Archive" (`POST /learning-materials/{id}/archive`, owner decision N10):
   * the record is kept, leaves every list, and there is no restore.
   */
  deleteMaterial: boolean;
}

const MATERIALS_ON_SUPABASE: MaterialsCapabilities = {
  filesAndLinks: true, links: true, draftWorkflow: true, editMaterial: true, deleteMaterial: true,
};

const MATERIALS_ON_API: MaterialsCapabilities = {
  filesAndLinks: true, links: true, draftWorkflow: true, editMaterial: true, deleteMaterial: true,
};

export function materialsCapabilities(): MaterialsCapabilities {
  return onApi() ? MATERIALS_ON_API : MATERIALS_ON_SUPABASE;
}

/**
 * Whether the signed-in person may read and manage learning materials on `teacher/materials`. On the API build a school
 * administrator and a holder of the Academics area may for any class; a teacher may for the class and subject they are assigned to
 * teach (create, edit, publish, unpublish and archive; the API checks the assignment on every write, and a material shared with
 * every class stays office-only, `apps/api/docs/TEACHER-READS.md` part 4).
 */
export function canManageMaterials(adminAreas: readonly string[], role?: string): boolean {
  return !onApi() || role === "school_admin" || role === "teacher" || adminAreas.includes("academics");
}

/** Gate & reception visitor log (admin/visitors, teacher/visitors and staff/visitors). */
export interface VisitorsCapabilities {
  /** Escalating an existing visit to the principal's office after arrival (`POST /gate-visits/{id}/escalate` on the API; the same right as advancing a visit). */
  escalateAfterArrival: boolean;
}

const VISITORS_ON_SUPABASE: VisitorsCapabilities = { escalateAfterArrival: true };
const VISITORS_ON_API: VisitorsCapabilities = { escalateAfterArrival: true };

export function visitorsCapabilities(): VisitorsCapabilities {
  return onApi() ? VISITORS_ON_API : VISITORS_ON_SUPABASE;
}

/** Teacher homework management (teacher/homework). */
export interface HomeworkCapabilities {
  /** Editing a homework item after it is set. */
  editHomework: boolean;
  /** Archiving a homework item after it is set. */
  deleteHomework: boolean;
  /** Choosing how learners hand work in. */
  handInMethod: boolean;
  /** Structured "For parents" guide. */
  parentGuide: boolean;
  /** Reading handed-in counts ("12 of 43 handed in"): `handed_in_count` on the homework items (W2.1). */
  submissions: boolean;
  /** Attaching files or links to homework (waits on API file storage, A5 / FIG-1873). */
  attachments: boolean;
  /** Leaving instructions blank. */
  optionalInstructions: boolean;
}

const HOMEWORK_ON_SUPABASE: HomeworkCapabilities = {
  editHomework: true,
  deleteHomework: true,
  handInMethod: true,
  parentGuide: true,
  submissions: true,
  attachments: true,
  optionalInstructions: true,
};

const HOMEWORK_ON_API: HomeworkCapabilities = {
  editHomework: true,
  deleteHomework: true,
  handInMethod: true,
  parentGuide: true,
  submissions: true,
  attachments: true,
  optionalInstructions: true,
};

export function homeworkCapabilities(): HomeworkCapabilities {
  return onApi() ? HOMEWORK_ON_API : HOMEWORK_ON_SUPABASE;
}

/**
 * Whether the signed-in person may read and set homework on `teacher/homework`. On Supabase every teacher may. On the API
 * build a school administrator and a holder of the Academics area may for any class, and a teacher for the class and subject
 * they are assigned to teach (the API checks the assignment on every write, `apps/api/docs/TEACHER-READS.md` part 4; a teacher
 * without the Academics area reads their classes' homework from `GET /me/teaching/homework-items`).
 */
export function canManageHomework(adminAreas: readonly string[], role?: string): boolean {
  return !onApi() || role === "school_admin" || role === "teacher" || adminAreas.includes("academics");
}

/** The audit log screen (admin/audit). */
export interface AuditCapabilities {
  /**
   * Opening an event to see which fields of which record changed, with the values. The API's audit rows carry no detail, by design
   * (it can hold names, amounts and health information, and its shape differs by event): a row says what happened, who and when.
   */
  fieldChanges: boolean;
  /**
   * "Every change made in the school". On the API the log is the school's business events only: sign-in, session and two-step events,
   * refusals, read events, personal settings and any kind of event nobody classified on purpose are never shown to a school.
   */
  everyChange: boolean;
}

const AUDIT_ON_SUPABASE: AuditCapabilities = { fieldChanges: true, everyChange: true };
const AUDIT_ON_API: AuditCapabilities = { fieldChanges: false, everyChange: false };

export function auditCapabilities(): AuditCapabilities {
  return onApi() ? AUDIT_ON_API : AUDIT_ON_SUPABASE;
}

/**
 * The Figbloom platform console (`/platform/*`, `super_admin`).
 * On the API build (slice P2 of `apps/api/docs/PLATFORM-CONSOLE.md`), only the Tenants directory + onboarding
 * (`GET/POST /v1/platform/schools`) and System health (`GET /v1/platform/ops/status`) are backed; every other page
 * and every unbacked or invented widget is hidden until its API slice or owner decision lands.
 */
export interface PlatformCapabilities {
  /** `/platform/organizations` — needs platform organisations read endpoints (slice P3) and Q1 for lifecycle. */
  organizationsPage: boolean;
  /** `/platform/curriculum` — blocked on owner decision Q6 (platform-verified vs per-school KICD catalogue). */
  curriculumPage: boolean;
  /** `/platform/usage` — needs counts-only owner function (slice P4) and Q2 for licensed seats. */
  usagePage: boolean;
  /** `/platform/incidents` — hand-typed incident list backed by migration 121 and the platform incident routes. */
  incidentsPage: boolean;
  /** `/platform/subscriptions` — needs the platform billing API (slice S6a, D3). */
  subscriptionsPage: boolean;
  /** `/platform/invoices` — backed by the API billing endpoints and the S6c API page. */
  invoicesPage: boolean;
  /** `/platform/impersonation` — blocked on owner decision Q3 (impersonation / explicit support sessions). */
  impersonationPage: boolean;
  /** `/platform/audit` — needs platform-wide audit read endpoint (slice P5) and Q5 retention policy. */
  auditPage: boolean;
  /**
   * What each school's detail on `platform/tenants` shows besides its directory record: headcounts (active learners, staff and guardian
   * links, `GET /v1/platform/usage`), its plan, price and renewal (`GET /v1/platform/subscriptions`), and its Figbloom invoice balance
   * (`GET /v1/platform/invoices`). All three reads are counts or money records the platform already owns. MRR and seats are the next flag.
   */
  tenantFiguresAndBilling: boolean;
  /**
   * MRR and learner seats (licensed against used) on `platform/tenants`. Hidden on the API build by decision, not by a missing read:
   * the API owns Figbloom's billing (Q2, 2026-11-25) but no plan has a seat count, and a revenue figure worked out from list prices
   * and trials would be an estimate shown as a fact ("do not invent MRR or seat counts", `docs/web-on-api/platform-console.md`).
   */
  tenantMrrAndSeats: boolean;
  /** Activate, suspend, reactivate and move between organisations on `platform/tenants` (Q1 / R5). */
  tenantLifecycleActions: boolean;
  /** School administrators list/invite/remove on `platform/tenants` (slice P3). */
  tenantAdminsPanel: boolean;
  /** Illustrative "Daily active users" and "Role adoption" widgets (risk R6: never shown on the API build). */
  tenantIllustrativeCharts: boolean;
  /** Live external provider pings (Supabase/M-Pesa/Resend/Storage/Bloom) on `platform/health` (Q7). */
  liveProviderChecks: boolean;
}

const PLATFORM_ON_SUPABASE: PlatformCapabilities = {
  organizationsPage: true,
  curriculumPage: true,
  usagePage: true,
  incidentsPage: true,
  subscriptionsPage: true,
  invoicesPage: true,
  impersonationPage: true,
  auditPage: true,
  tenantFiguresAndBilling: true,
  tenantMrrAndSeats: true,
  tenantLifecycleActions: true,
  tenantAdminsPanel: true,
  tenantIllustrativeCharts: true,
  liveProviderChecks: true,
};

const PLATFORM_ON_API: PlatformCapabilities = {
  organizationsPage: true,
  curriculumPage: false,
  usagePage: true,
  incidentsPage: true,
  subscriptionsPage: true,
  invoicesPage: true,
  impersonationPage: false,
  auditPage: true,
  tenantFiguresAndBilling: true,
  tenantMrrAndSeats: false,
  tenantLifecycleActions: false,
  tenantAdminsPanel: true,
  tenantIllustrativeCharts: false,
  liveProviderChecks: false,
};

export function platformCapabilities(): PlatformCapabilities {
  return onApi() ? PLATFORM_ON_API : PLATFORM_ON_SUPABASE;
}

/**
 * The student pages (student/*): what a learner can do on this backend. A flag is true where that backend offers the control. The
 * API serves a learner the same family reads a parent has, plus their own record, exams and chat (apps/api/docs/STUDENT-ACCOUNTS.md);
 * what it does not give is listed in docs/web-on-api/student-pages.md (findings student-web-N).
 */
export interface StudentCapabilities {
  /** "Mark as handed in", the Done tab and the done state (W2.1: `PUT .../homework/{id}/done`; no file is attached on the API build). */
  homeworkDone: boolean;
  /** The teacher's worksheets and videos on a piece of work, and attaching a file to hand in (file storage, A5 / FIG-1873). */
  homeworkFiles: boolean;
  /** The teacher's name and the hand-in method on the learner's family-scoped homework read. */
  homeworkDetails: boolean;
  /** Opening a learning material's file (file storage, A5 / FIG-1873: the API holds the title and note only). */
  materialFiles: boolean;
  /** The live-class banner on Today (online classes are not on the API: C13). */
  liveClasses: boolean;
  /** A higher-education learner's timetable and course results (no read of a learner's own sections or grades on the API: student-web-4). */
  higherEdPages: boolean;
  /** Published results over time from the learner's own family-scoped results read (up to 500 rows across terms). */
  progressOverTime: boolean;
  /** Missed or excused papers under an exam (W2.14: `absence` on the learner's results read; never counted as 0). */
  examAbsences: boolean;
  /** Download a report card as a PDF (the learner read gives a summary, not the subject rows; the PDF is made per class). */
  reportCardPdf: boolean;
  /** API only: report cards shown as a summary list. */
  familyReportCards: boolean;
  /** Invoice and receipt signatures on Fees (signatures wait on C12 / FIG-1880). */
  signatures: boolean;
  /** Send a proof of payment. On the API it is the pasted confirmation message only (`POST .../finance/proofs`; W2.20). */
  paymentProofSubmit: boolean;
  /** A photo or PDF of the slip with a proof: needs object storage that is not set up (A5 / F2). Off on the API build: the form offers paste-only. */
  paymentProofFiles: boolean;
  /**
   * Online M-Pesa: a prompt sent to the family's phone. True where the backend can send one. On the API build it is decided PER SCHOOL as well: the school must have
   * connected its own paybill and tested it (apps/api migration 176), which a screen reads with `fetchMpesaPromptAvailable`; until that says yes the "Pay with M-Pesa"
   * button reads "How to pay", is not the main button, and opens the school's own paybill, till and bank details (`mpesaPromptStart` is the starting answer).
   */
  mpesaPrompt: boolean;
  /** "Your score", released results and a review of a marked paper under Exams & tests (the API marks a learner's attempt but tells them no score). */
  examScores: boolean;
  /** The study helper's checks of the learner's opt-in at an opt-in school and of an exam being open (the API's /ai/query does neither: student-6). */
  studyHelperChecks: boolean;
}

const STUDENT_ON_SUPABASE: StudentCapabilities = {
  homeworkDone: true, homeworkFiles: true, homeworkDetails: true, materialFiles: true, liveClasses: true, higherEdPages: true,
  progressOverTime: true, examAbsences: true, reportCardPdf: true, familyReportCards: false,
  signatures: true, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, examScores: true, studyHelperChecks: true,
};

const STUDENT_ON_API: StudentCapabilities = {
  homeworkDone: true, homeworkFiles: true, homeworkDetails: true, materialFiles: true, liveClasses: false, higherEdPages: true,
  progressOverTime: true, examAbsences: true, reportCardPdf: true, familyReportCards: true,
  signatures: false, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, examScores: true, studyHelperChecks: true,
};

export function studentCapabilities(): StudentCapabilities {
  return onApi() ? STUDENT_ON_API : STUDENT_ON_SUPABASE;
}
