import type { Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Announcements: 10 realistic Kenyan-school notices, all created with `channels: ["in_app"]` only (never push/sms/email)
 * and published. Idempotent by subject; already-published announcements are left untouched.
 */
interface PlannedAnnouncement {
  subject: string;
  body: string;
  audience: Record<string, unknown>;
}

const mod: DemoModule = {
  name: "announcements",
  about: "announcements: school notices, in_app only",
  async run(ctx) {
    await ctx.step("announcements", async () => {
      const targetClass =
        ctx.classes.find((c) => String(c.name) === "Grade 8 Cedar") ??
        ctx.classes.find((c) => ctx.learnersIn(c.id as string).length > 0) ??
        ctx.classes[0];

      const planned: PlannedAnnouncement[] = [
        {
          subject: "Term 1 2027 opening dates and reporting times",
          audience: { kind: "whole_school" },
          body:
            "Dear Parents, Guardians and Staff,\n\n" +
            "Following the close of Term 3 on Friday 27 November 2026, Kijani Ridge Academy opens for Term 1 2027 on Monday 4 January 2027.\n\n" +
            "- Boarders report on Sunday 3 January 2027 between 2:00 pm and 5:00 pm in full school uniform.\n" +
            "- Day scholars report on Monday 4 January 2027 by 7:30 am for opening assembly.\n\n" +
            "We wish all our families a restful and safe December holiday.",
        },
        {
          subject: "Term 3 fee balances and payment options",
          audience: { kind: "role", role: "parent" },
          body:
            "Dear Parents and Guardians,\n\n" +
            "Thank you for your continued support throughout Term 3 2026. Please check your child's current fee statement on the Fees page and clear any outstanding Term 3 balance ahead of Term 1 opening on Monday 4 January 2027.\n\n" +
            "All fee payments should be made using the school's official M-Pesa Paybill or bank account details listed on the Fees page, quoting the learner's admission number as the account reference. Cash is not encouraged at the gates.",
        },
        {
          subject: "December holiday homework and reading programme",
          audience: { kind: "whole_school" },
          body:
            "Dear Learners and Parents,\n\n" +
            "Teachers have posted CBE holiday practice tasks and reading prompts on the Homework page for every class from PP2 to Grade 10. " +
            "We encourage learners to read for at least 20 minutes daily (English and Kiswahili readers) and complete their exercise-book tasks before reporting in January.",
        },
        {
          subject: "End-of-year prize-giving and concert thank-you",
          audience: { kind: "whole_school" },
          body:
            "Thank you to all parents, guardians, learners, club patrons and staff who attended our Term 3 prize-giving ceremony and Music & Drama showcase on 25 November 2026. " +
            "Congratulations to our award winners across academics, athletics, debating and community service.",
        },
        {
          subject: "2027 school uniform and booklist guide",
          audience: { kind: "whole_school" },
          body:
            "As families prepare for 2027, please ensure every item of uniform—especially sweaters, games kits and tracksuits—is clearly labelled with the learner's name and class.\n\n" +
            "Updated class booklists and stationery checklists for PP2 through Senior School are available at the school office and on the Learning Materials page.",
        },
        {
          subject: "Term 1 2027 school transport routes and pick-up times",
          audience: { kind: "whole_school" },
          body:
            "Our Nakuru school transport routes (Milimani, Section 58, Lanet, Kiamunyi and Naka) resume normal morning and afternoon runs on Monday 4 January 2027.\n\n" +
            "Registered day scholars should be at their designated stage 5 minutes before the scheduled pick-up time. Parents wishing to update their stop for Term 1 should inform the transport office before opening week.",
        },
        {
          subject: "Pre-opening staff briefing and schemes of work",
          audience: { kind: "roles", roles: ["school_admin", "teacher", "staff"] },
          body:
            "All teaching and support staff are reminded of the pre-opening staff briefing on Friday 2 January 2027 at 8:30 am in the main staffroom.\n\n" +
            "Teaching staff should bring Term 1 2027 schemes of work aligned to KICD learning areas, class handover notes and laboratory/resource requisitions.",
        },
        ...(targetClass
          ? [
              {
                subject: `${String(targetClass.name)}: holiday project and 2027 transition`,
                audience: { kind: "class", class_id: targetClass.id as string },
                body:
                  `Dear ${String(targetClass.name)} families,\n\n` +
                  "Learners should complete their Term 3 reflection folder and community-service log over the December break. " +
                  "Class teachers will review portfolios during the first week of Term 1 2027 as learners prepare for the next grade.",
              },
            ]
          : []),
        {
          subject: "Lost and found items at reception",
          audience: { kind: "whole_school" },
          body:
            "Several unlabelled sweaters, PE kits, water bottles, mathematical sets and lunchboxes collected during Term 3 are held at the main reception office.\n\n" +
            "Parents and learners may collect lost property on weekdays between 8:30 am and 3:30 pm until Friday 18 December 2026.",
        },
        {
          subject: "Grade 9 and Senior School CBE pathway orientation (2027)",
          audience: { kind: "whole_school" },
          body:
            "In readiness for the 2027 academic year, Kijani Ridge Academy will host a parent and learner CBE pathway orientation covering STEM, Social Sciences and Arts & Sports pathways during week 2 of Term 1.\n\n" +
            "Exact dates and room allocations will be shared on the school noticeboard once classes settle in.",
        },
      ];

      const existingRows = await ctx.list("/v1/tenants/{tenantId}/communications/announcements", "announcements");
      const bySubject = new Map<string, Row>();
      for (const a of existingRows) {
        const key = String(a.subject ?? "").trim();
        if (key && !bySubject.has(key)) bySubject.set(key, a);
      }

      let added = 0;
      let published = 0;
      let alreadyPublished = 0;

      for (const item of planned) {
        let row = bySubject.get(item.subject.trim());
        if (!row) {
          const res = await ctx.client.post("/v1/tenants/{tenantId}/communications/announcements", {
            ...ctx.t,
            body: {
              subject: item.subject,
              body: item.body,
              audience: item.audience,
              channels: ["in_app"],
            },
          });
          row = res.announcement as Row;
          bySubject.set(item.subject.trim(), row);
          added++;
        }
        if (!row.published_at) {
          await ctx.client.post("/v1/tenants/{tenantId}/communications/announcements/{announcementId}/publish", {
            path: { tenantId: ctx.tenantId, announcementId: row.id as string },
            tenantId: ctx.tenantId,
          });
          published++;
        } else {
          alreadyPublished++;
        }
      }

      return `${added} added, ${published} published, ${alreadyPublished} already published (of ${planned.length}); all in_app only`;
    });
  },
};

export default mod;
