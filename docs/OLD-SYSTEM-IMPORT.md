# Import from the old system

People > **Import from the old system** (`admin/old-system-import`, web only). A school moving to Figbloom chooses the files its old
school system exported, unchanged, and the page puts what they hold where it belongs. Built for Lite View Junior Academy's exports
(December 2026); any system that writes the same three exports works.

## The files

Each file is recognised by its header row, whatever it is called. CSV, an HTML table saved as `.xls` ("Export to Excel" in many
systems) and a real `.xlsx` (first sheet) are all read in the browser (`apps/web/src/lib/oldSystem/tableFiles.ts`; `.xlsx` is
unzipped with the browser's own `DecompressionStream`, no library). An old binary `.xls` (Excel 97-2003) is refused with a message.

| Export | Recognised by | What is used |
|---|---|---|
| Students and parents | `admission_no` and `guardian_1_name` | name, gender, class, day/boarder, date of birth, religion, status, balance, guardians 1-5 |
| Detailed invoice ledger | `ADM No`, `Student Name` and `<item> (Billed)` columns | each learner's billed items (activities, bus charges) and the invoice balance |
| Transport report | `ADM` (or the same column renamed `ADM No`, `admission_no`, `Admission No`, `admission_number` or `Admission Number`), `Route / Stage`, `Way` | each rider's stage (a list of areas) and one way / both ways |

## The four steps

Every step goes through an import Figbloom already has. Nothing new is written to the database by this page itself, and each step
can be run again: what is already in is not added twice.

1. **Learners**: current learners not in the school are added (`POST .../imports/learners/preview|apply`, then each is put in their
   class of the same name in Figbloom's current academic year). A class the school does not have this year stops the step and is
   named. If the old system has already moved its learners up for next year, set next year up in Figbloom first.
2. **Parents and guardians**: one row per guardian (`POST .../imports/guardians/preview|apply`). Relations other than mother/father
   become "guardian". E-mails the old system made up (`name-203@...`) are left out unless the office ticks "keep"; they reach nobody
   in the family, or a stranger. A phone of only zeros is no phone. Stand-in names ("Parent2 Parent2") are imported and listed.
3. **Bus, activities and other details**: the office matches each stage once to a Figbloom stop (a stage whose areas equal a fare
   band's areas, with one stop in that band, is matched for it) and sees where the band's price differs from the old price. Ledger
   items with a Figbloom activity of the same name, taken by fewer than half the learners, are ticked as activities. Religion and date
   of birth are filled only where Figbloom has none. Checked and saved through the "Update learners from CSV" import
   (`POST .../imports/learner-updates/preview|apply`, `apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md`): admission_no and only the
   columns in use of religion, date_of_birth, route, stop, trip, activities, since each group needs its own right. The file is cut
   into parts of at most 1,000 rows (the API's limit) and 500 changes: the API saves a file's changes one after another in one
   request, and 396 changes took about 60 s locally, so a part fits inside the 120 s a request may take. A row the check finds a
   problem with stops the whole import; the office can leave those learners out (named, with "Put them back") and save the rest. The
   file can also be downloaded. Needs the API with migration 197 released before this page.
4. **Balances from before this term**: older balance = the students file's balance minus the ledger's invoice balance for this term.
   Figbloom bills this term itself, so only the older part comes in, as a charge "Balance brought forward from the old system"
   (`POST .../finance/arrears/import`, 200 at a time). A learner in credit is listed, not brought in (Figbloom holds no credit). The
   page first reads the term's invoices: a learner already charged with that reason is not charged again, and in a term that may still
   be billed (the current term, or one that has not ended) a learner with no invoice waits for the term's bill, because the billing run
   skips a learner who already has an invoice in the term (`apps/api/src/modules/finance/billingPlan.ts`). Fees > Import arrears has
   no such check.

## Owner's decisions (December 22, 2026)

- Learners who left and alumni are skipped, with their balances.
- Only the older balance comes in; Figbloom bills the current term from its own fee structure.
- Each stage is matched once to a route and stop; riders whose stage has no stop stay off the bus.
- For Lite View, Ballet, Karate and Skating are activities; French and Coding and Robotics are class-level fees.

## Code

- `apps/web/src/lib/oldSystem/` reading the files (`tableFiles.ts`, `oldSystemFiles.ts`) and the plan of each step (`oldSystemPlan.ts`).
- `apps/web/src/screens/admin/OldSystemImport.tsx` and `OldSystemImportView.ts` the page.
- `packages/shared/src/api/oldSystemImportApi.ts` what the page reads from the school, the balance check and the balance import.
