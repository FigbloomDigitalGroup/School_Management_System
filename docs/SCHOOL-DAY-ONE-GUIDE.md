# Figbloom Schools — Day-One School Setup Guide

A one-page operational guide for school administrators starting on **https://schoolmanagement.figbloom.org**.

---

## 1. Day-One Setup Order

Each step runs in the web console; no developer is needed once your school exists.

1. **Accept your invitation (and, if you want it, turn on two-step sign-in)**
   - Open your invitation e-mail (valid 72 hours), set a password, and sign in.
   - Two-step verification (authenticator app) is your choice. We recommend it for school administrators and anyone granted the **Fees** area. To turn it on, open **My account → Two-step verification → Set up**, and save your recovery codes in a safe place. Once it is on, you are asked for a code every time you sign in.
2. **Configure school basics (`School settings`)**
   - Set **Term dates** (the current term must be active before taking attendance, billing, or running exams).
   - Upload the school crest, and enter **Payment methods** (Paybill, Till, or bank details + payment notes — requires confirming your password).
   - Optional: use the **Operations** link on School settings for Boarding houses, Library catalogue, Exeats, NEMIS fields, and data-retention rules.
3. **Create classes and subjects (`Classes`, `Subjects`)**
   - Add classes (bulk add supported) and set class teachers.
   - Add subjects (or click **Add from KICD** for CBE learning areas; link any existing subject to a learning area using its **Learning area** choice so the CBE gradebook shows strands).
4. **Add staff, teaching assignments & admin access (`Students & staff`, `Access & roles`)**
   - Add teachers, drivers, and office/support staff on the Staff tab (and assign teachers' qualified subjects if used).
   - Assign **Teaching assignments** (who teaches which subject in which class): teachers can only take registers, set homework, upload materials, and create exam papers for their assigned classes and subjects.
   - Under **Access & roles**, grant admin areas per person (e.g. `Fees` for the bursar, `People`, `Academics`, `Medical`, `Transport`, `Communication`, `Visitors`, `Leave`, `Inventory`, `Activities`).
5. **Import learners and guardians (`Students & staff`)**
   - Import learners via CSV or add them individually. The learner file has no guardian columns.
   - Then import their guardians from a second CSV (`Import guardians from CSV`: one row per guardian per learner, found by admission number; a parent with two children goes on two rows and is added once), or add them one learner at a time from **Manage**. Include an e-mail address wherever you can: that is how a guardian is invited.
   - Later, to change what the school knows about learners who are **already on the roster** (their details, class, bus route and stop, activities, boarding house), use `Update learners from CSV` on the same page; for bus lists only, `Import bus riders` on the **Fleet** page. One row per learner, found by admission number; a blank cell leaves that detail as it is; routes, stops, classes, activities and houses must already exist; a class or house is given only to a learner who has none; activities are only added; boarders are not put on a bus; health information is not imported; at most 1,000 rows and 500 changes per file (split a bigger file, for example one file per class). The file is checked first and nothing is changed until every row is right (`apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md`).
6. **Invite everyone to sign in (`Sign-in invitations`)**
   - **Staff** tab: send e-mail invitations (or copy one-time links if e-mail is unavailable).
   - **Guardians** tab: send e-mail invitations to parents with e-mail addresses; for parents without e-mail, use **Create phone links** (batches of 25) to generate one-time shareable links/codes.
   - **Learners** tab: create learner login IDs and print one-time login slips (or use **Reset passwords** in batches of 50 to reprint slips). *Note: legacy passwords cannot be imported across systems, so everyone sets a new password once.*
7. **Publish timetable, bill the term & open academics (`Classes`, `Fees`, `Exams`, `Report cards`)**
   - Add periods in each class's **Timetable** window and press **Publish** (learners and parents only see published timetables).
   - Under **Fees**, add fee items and run term billing to generate invoices (families then see balances and Paybill/Till/bank instructions).
   - Teachers record attendance, enter marks, and prepare draft report cards; the office publishes exam results and sends published report cards to families.

---

## 2. Important Day-One Operational Notes

- **Shared school Wi-Fi sign-in limit:** Production limits sign-in bursts per IP address (5 attempts per burst, refilling 2 every 5 seconds — roughly 29 sign-ins per minute from one school Wi-Fi). Stagger staff sign-ins over a few minutes rather than having an entire staff meeting sign in at the same second. Sessions last up to 8 hours, so staff normally sign in once a day.
- **No permanent deletes for key records:** Learners and staff are **archived** (never permanently deleted) so attendance, fees, and academic history stay intact. Published exam marks are final and corrected via append-only **mark corrections** with a reason.

---

## 3. What Schools Will NOT Have on Day One

Share these expectations clearly with the school before launch:

- **No automated M-Pesa STK Push prompt:** Parents cannot trigger an instant STK prompt from the app yet. Instead, parents view the school's Paybill, Till, or bank details and submit a payment proof (with receipt/reference and optional slip upload) for the bursar to confirm.
- **No automated SMS or WhatsApp alerts:** Absence alerts, fee reminders, and announcements are delivered in-app (and account invitations/resets via e-mail or one-time links/slips). Automated SMS delivery is disabled until an SMS gateway is enabled.
- **No live classes or in-app voice/video calls:** LiveKit calls and live classes are hidden across web and mobile until provisioned.
- **No Bloom v2 AI extras:** Web search, AI comment drafting, AI announcement drafting, AI setup planning, and inventory stock insights are off. (Standard rule-based/core study-helper settings remain available where enabled.)
- **No digital signatures:** Guardian/parent signature requests on announcements, invoices, and report cards are off.
- **No "Clubs & achievements" report-card section toggle:** Activity events exist in the system, while the printed report-card clubs option remains gated pending layout sign-off.
- **No Figbloom HR leave handoff:** Schools manage teacher/staff leave requests natively inside Schools; external HR leave integration is off.
- **Mobile app store release pending:** Until the Play Store / App Store release is published, staff, parents, and learners should use **https://schoolmanagement.figbloom.org** in their phone or desktop browser.
