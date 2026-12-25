// The new API's client side (FIG-1890). Schema types are in ./schema (generated; `npm run api:types`), not re-exported:
// import `paths` or `components` from "./api/schema" where a type is needed.
export * from "./modulesApi";
export * from "./mpesaConnectionApi";
export * from "./subjectAreasApi";
export * from "./errors";
export * from "./tokenStore";
export * from "./client";
export * from "./paging";
export * from "./poll";
export * from "./authApi";
export * from "./figbloomAuthApi";
export * from "./sessionLifecycle";
export * from "./qrCode";
export { apiLoadSchoolSession, adminAreasFromPermissions, accentFromApi, tenantFromApi, profileFromApi, roleOutsideSchools, viewOfMe, isRole, forgetApiSchools, type ApiSchoolSession, type MeView, type MembershipView } from "./sessionApi";
export * from "./sessionEvents";
export * from "./signInFlow";
export {
  apiLookupSchool, apiSearchSchools, apiLoginWithSchool, schoolFromInput, parseSchoolLookup, parseSchoolSearch,
  PUBLIC_SCHOOL_SEARCH_MIN_CHARS, SchoolNotFoundError, type SchoolLookup, type PublicSchoolHit,
} from "./schoolLookupApi";
export { apiPhoneProfile, apiPhoneSchool, apiMyAdminAreas, apiMySchoolSuspended, apiSetActiveSchool } from "./phoneOpenApi";
export { apiActiveRole, apiFetchOwnLearner, isNoLearnerError, type OwnLearner } from "./ownLearner";
export { weekFromFamilyTimetable, workItemFromFamily } from "./studentApi";
export { apiFetchChildTimetable, type ChildTimetableView } from "./familyTimetableApi";
export { classGroupFromApi, termFromApi, subjectFromApi, yearNumberOf, listAcademicYears, listAcademicTerms, currentAcademicYear, apiPromoteClass, apiFetchPromotionTargets, apiFetchPromotionRosterRead, apiMayTakeLearnersOffRoll, type ApiPromotion } from "./setupApi";
export { apiEnsureAcademicYear, apiCreateClassesInYear, apiFetchNextYearSetup, apiSetUpNextYear, newClassesFromProposals, type ApiNextYearSetup, type NextYearTarget, type NextYearResult } from "./setupApi";
export {
  LearnerPlacementError, apiAddStaff, apiArchiveStaff, apiRestoreStaff, apiFetchArchivedStaff, apiAddGuardian, ImportRejectedError, apiImportLearners,
  IMPORT_BATCH_ROWS, peopleErrorText, readableApiError, type NewStaffMember, type NewGuardianContact, type ImportLearnerRow, type ImportOutcome, type ImportProblem,
  GUARDIAN_IMPORT_COLUMNS, guardianImportTemplate, apiPreviewGuardianImport, apiApplyGuardianImport,
  type GuardianImportPreview, type GuardianImportResult, type GuardianImportRow,
  LEARNER_UPDATES_COLUMNS, LEARNER_UPDATES_APPLY_TIMEOUT_MS, LEARNER_UPDATES_MAX_CHANGES, learnerUpdatesImportTemplate, apiPreviewLearnerUpdatesImport, apiApplyLearnerUpdatesImport,
  type LearnerUpdatesImportPreview, type LearnerUpdatesImportResult, type LearnerUpdatesGroup,
} from "./peopleApi";
export {
  apiInviteStaff, apiInviteDriverByPhone, apiRevokeStaffInvitation, apiInviteGuardian, apiListGuardianInvitations, apiRevokeGuardianInvitation, apiIssueMemberReset,
  apiPreviewGuardianInvitation, apiAcceptGuardianInvitation,
  guardianInviteMethod, guardianEmailProblem, apiSetGuardianEmail, acceptInviteLink, resetPasswordLink,
  type InvitationDelivery, type InvitationSent, type StaffInviteRole, type GuardianInviteMethod, type GuardianInvitation, type GuardianInvitationStatus,
  type GuardianInvitationPreview, type SmsInviteReason,
} from "./invitationsApi";
export {
  apiBulkInviteStaff, apiBulkInviteGuardians, apiBulkInvitePhoneGuardians, apiBulkCreateStudentAccounts, apiBulkResetStudentPasswords,
  apiSignInStatus, apiSignInStatusAll, apiSignInAccess, splitInvitationAnswer, splitLoginAnswer,
  signInPersonFromApi, type BulkAnswer, type GuardianToInvite, type SignInStatusPage,
} from "./bulkInvitationsApi";
export {
  apiListExamAttempts, apiMarkExamAttempt, apiReleaseExamResults, apiOverrideExamAttempt, apiSendExamToGradebook, apiFetchChildOnlineExams,
  type ApiExamAttemptRow,
} from "./examPapersApi";
export { recentAnnouncementFromApi, activeApiChannels } from "./announcementsApi";
export {
  feeItemFromApi, apiListFeeCategories, apiCreateFeeCategory, apiUpdateFeeCategory, apiListFees, apiCreateFee, apiUpdateFee, apiArchiveFee,
  apiListFeeChoices, apiAddFeeChoices, apiRemoveFeeChoices, apiFetchBillingPreview, apiFetchFeeStructureReport, FEE_CHOICES_PER_CALL,
  type ApiFeeCategory, type ApiFee, type ApiFeeChoice, type ApiFeeChoicesChange, type ApiBillingPreview, type ApiFeeStructureReport,
  type NewStructuredFee, type FeeFrequencyValue, type FeeAudienceValue,
} from "./feesApi";
// "Add missed fees" (migration 195): what a billed term's invoices are missing, and the run that adds it
export { apiFetchMissedFeesPreview, apiAddMissedFees, type ApiMissedFeesPreview, type ApiMissedFeesRun } from "./feesApi";
export {
  apiListFareBands, apiCreateFareBand, apiUpdateFareBand, apiListStopsWithBands, apiAssignStopsToBand, apiSetRiderTrip, apiFetchTransportReport,
  type ApiFareBand, type ApiBandTermPrice, type ApiTransportReport, type ApiTransportStop, type ApiRiderAssignment, type RiderTrip, type NewFareBand,
  type BandTermPrice,
} from "./transportPricesApi";
export type { FeeUnitPeriodValue } from "./feesApi";
export { earlySignOutFromApi, ATTENDANCE_WRITE_CONCURRENCY } from "./attendanceApi";
// Fee structure slice 3 (activity fees): the activity-fee conflict, the activities report, and the fee source types
export { ActivityFeeConflictError, isActivityFeeConflict, parseAlreadyInActivityOfFee } from "./activitiesApi";
export {
  apiFetchActivityReport, ACTIVITY_NOT_BILLED_REASON_LABEL,
  type ApiActivityReport, type ApiActivityReportRow, type ApiActivityReportMember, type ApiActivityReportParticipant, type ActivityNotBilledReason,
} from "./activityReportApi";
export type { FeeSourceValue, NewFeeSourceValue } from "./feesApi";
export { API_LEAVE_REASON_MIN, leaveRequestFromApi, leaveStatusFromApi } from "./leaveApi";
export {
  apiPublishClassReportCard, apiSendReportCard, apiCanWriteCompetencyRatings, resetCompetencyRatingVersions, apiFetchReportCardComments, apiSaveReportCardComments,
  apiReportCardRights, reportCardPostBody, COMMENT_PUT_LIMIT,
  type ApiReportCardChoice, type ReportCardCommentRow, type ReportCardCommentEntry, type ReportCardRights,
} from "./reportCardsApi";
export { inventoryItemFromApi, inventoryIssueFromApi, INVENTORY_ISSUE_CONCURRENCY } from "./inventoryApi";
export {
  accessLockedReason, apiFetchAccessPeople, apiFetchStaffAreas, apiSetStaffAreas, apiFetchGuardianAccess, apiSetGuardianAccess, guardianAccessFromCodes, apiFetchOrgDelegations,
  apiRevokeOrgDelegations, describeDelegatedCode, GUARDIAN_READ, GUARDIAN_WRITE, type AccessPerson, type GuardianAccess, type OrgDelegation,
} from "./accessApi";
export { apiFetchMyAccountSummary, apiFetchMyProfile, apiFetchNotificationPreferences, apiSetNotificationPreferences, apiUpdateMyProfile, notificationPreferencesFromApi } from "./accountApi";
export {
  apiFetchChildMaterials, apiFetchChildReportCards, apiFetchParentMessages, levelOfChildClass, type FamilyMaterialView, type FamilyReportCardView,
} from "./parentApi";
export { apiAnswerMedicationConsent, type FamilyHealthView, type MedicationAuthorizationView } from "./parentHealthApi";
export { apiFetchFamilyRides, apiFetchTransportNotifications, apiMarkTransportNotificationRead, transportNotificationsFromApi, rideStatusText, ridesFromTransport, type FamilyRide, type FamilyTransportNotification, type RideStatus } from "./parentBusApi";
export { apiCountUnreadNotices, inboxItemUnread } from "./noticesApi";
export { apiFetchMyStaffRecord, myStaffRecordFromApi, staffMayKeepVisitors, staffMayReadItems, type MyStaffRecord } from "./otherStaffApi";
export { API_BLOOM_PROMPT_MAX, apiFetchBloomReadiness, formatBloomPrompt, type BloomReadiness, type BloomScope } from "./aiApi";
export { SCHOOL_ACCESS_CODES, apiFetchMySchoolAccess, apiFetchOrgSchoolAdmins, apiGrantSchoolAccess, apiRemoveSchoolAccess, orgHomePath, type OrgSchoolAdminItem } from "./orgApi";
export {
  apiCreatePlatformInvoice,
  apiFetchPlatformAuditEvents,
  apiFetchPlatformInvoices,
  apiFetchPlatformOpsStatus,
  apiFetchPlatformOrganization,
  apiFetchPlatformOrganizationAdmins,
  apiFetchPlatformOrganizations,
  apiFetchPlatformSubscriptions,
  apiFetchPlatformSchool,
  apiFetchPlatformSchoolAdmins,
  apiFetchPlatformSchools,
  apiFetchPlatformUsage,
  apiInviteSchoolAdmin,
  apiSetPlatformPlanPrice,
  apiUpdatePlatformSubscription,
  apiLoadPlatformSession,
  apiMarkPlatformInvoicePaid,
  apiProvisionSchool,
  parsePlatformOpsStatus,
  platformInvoiceBalances,
  platformOrganizationFromApi,
  platformOrganizationToOrg,
  platformSchoolFromApi,
  platformSchoolToTenant,
  type OpsQueueStatus,
  type OpsReconciliationStatus,
  type OpsUnmatchedCasesStatus,
  type OpsWorkerStatus,
  type PlatformAdminItem,
  type PlatformAuditEventItem,
  type PlatformAuditPage,
  type PlatformBillingInvoice,
  type PlatformBillingInvoiceStatus,
  type PlatformInvoiceBalance,
  type PlatformOpsStatus,
  type PlatformPlanCode,
  type PlatformPlanPrice,
  type PlatformOrganizationItem,
  type PlatformSubscriptionItem,
  type PlatformSubscriptionUpdate,
  type PlatformSubscriptionsData,
  type PlatformSchoolItem,
  type PlatformSchoolOrganization,
  type PlatformUsageSchoolItem,
  type PlatformUsageSummary,
  type ProvisionSchoolInput,
  type ProvisionSchoolResult,
} from "./platformApi";
export { OpenRidersError, isOpenRidersError } from "./fleetApi";
export { feeTotalsFromInvoices } from "./adminOverviewApi";
export {
  apiQuestionsFromDrafts, apiCreateOnlineExamPaper, apiFetchMyTeachingPairs, apiPublishOnlineExamPaper, apiUpdateOnlineExamPaper,
  apiArchiveOnlineExamPaper,
} from "./examPapersApi";
export { apiArchiveLearningMaterial, apiCreateLearningMaterial, apiSetLearningMaterialPublished, apiUpdateLearningMaterial } from "./materialsApi";
export { visitFromApi, apiSubscribeVisits } from "./visitorsApi";
export * from "./storageApi";
export { apiFetchMyHomework, apiCreateHomework, apiFetchHomeworkSubjectsForClass } from "./homeworkApi";
export { apiCreateStudentAccount, apiFetchStudentAccountStatuses, STUDENT_ACCOUNT_STATUS_CONCURRENCY } from "./studentAccountsApi";

export * from "./orgSignupApi";
export * from "./schoolOperationsApi";
export * from "./admissionNumberingApi";
export * from "./storageApi";
export * from "./bankReconciliationApi";
export * from "./invoiceDeliveryApi";
export * from "./smsApi";
export * from "./teacherReportsApi";
export * from "./uniformApi";
export {
  apiFetchOldImportContext, apiCheckOldBalances, apiImportOldBalances, OLD_BALANCES_PER_CALL,
  type OldImportContext, type OldImportLearner, type OldImportStop, type OldImportTerm, type OldBalanceCheck, type OldBalancesResult,
} from "./oldSystemImportApi";
export * from "./invoiceActionsApi";
export * from "./notificationsApi";
export * from "./feeDiscountsApi";
export * from "./feeRemovalApi";
export * from "./expensesApi";
