import { useEffect, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { FileDown } from "lucide-react-native";
import {
  apiFetchChildReportCards, fetchDocumentSignatures, fetchMyReportCards, parentCapabilities,
  type FamilyReportCardView, type StoredReportCard, type StoredSignature,
} from "@figbloom/shared";
import { openReportCardPdf, pdfErrorMessage } from "../lib/reportCardFile";
import { ReportCardBody } from "./ReportCardBody";
import { Tap } from "../ui/Tap";
import { useTheme } from "../ui/ThemeContext";

/**
 * The report cards the school has sent out for one learner, newest term first.
 * On Supabase each opens to the full printable card and PDF download; on apps/api
 * it shows the published term summary, CBE strand levels and competencies.
 * Says nothing at all until there is a card, or if they can't be loaded (offline).
 */
export function ReportCards({ studentId, tint }: { studentId: string; tint: string }) {
  const { t, s, accentInk } = useTheme();
  const apiMode = parentCapabilities().familyReportCards;
  const [cards, setCards] = useState<StoredReportCard[] | null>(null);
  const [apiCards, setApiCards] = useState<FamilyReportCardView[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [signatures, setSignatures] = useState<StoredSignature[] | null>(null);
  const [making, setMaking] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);

  async function openPdf(card: StoredReportCard) {
    setMaking(card.id);
    setPdfError(null);
    try {
      await openReportCardPdf(card);
    } catch (err) {
      setPdfError(pdfErrorMessage(err));
    } finally {
      setMaking(null);
    }
  }

  useEffect(() => {
    let alive = true;
    setCards(null);
    setApiCards(null);
    setOpenId(null);
    setPdfError(null);
    if (apiMode) {
      apiFetchChildReportCards(studentId)
        .then((c) => { if (alive) setApiCards(c); })
        .catch(() => { if (alive) setApiCards([]); });
    } else {
      fetchMyReportCards([studentId])
        .then((c) => { if (alive) setCards(c); })
        .catch(() => { if (alive) setCards([]); });
    }
    return () => { alive = false; };
  }, [studentId, apiMode]);

  // Who has signed a card is read when it is opened (Supabase cards only).
  useEffect(() => {
    if (apiMode || !openId) return;
    let alive = true;
    setSignatures(null);
    fetchDocumentSignatures("report_card", [openId])
      .then((r) => { if (alive) setSignatures(r); })
      .catch(() => { if (alive) setSignatures([]); });
    return () => { alive = false; };
  }, [openId, apiMode]);

  if (apiMode) {
    if (!apiCards?.length) return null;
    return (
      <>
        <Text style={[s.h2, { marginTop: 20, marginBottom: 8 }]}>Report cards</Text>
        {apiCards.map((c) => {
          const open = c.id === openId;
          const summaryBits = [
            c.className,
            c.summary?.average !== null && c.summary?.average !== undefined ? `mean ${c.summary.average}%` : null,
            c.summary?.grade ?? null,
          ].filter(Boolean).join(" · ");
          return (
            <View key={c.id} style={[s.card, { marginBottom: 8, padding: 0 }]}>
              <Tap
                accessibilityRole="button"
                accessibilityState={{ expanded: open }}
                onPress={() => setOpenId(open ? null : c.id)}
                style={{ minHeight: 56, padding: 14, flexDirection: "row", alignItems: "center", gap: 10 }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14.5, fontWeight: "600", color: t.appSurface.ink }}>{c.termLabel}</Text>
                  <Text style={s.faint}>{summaryBits}</Text>
                </View>
                <Text style={{ fontSize: 13, fontWeight: "600", color: accentInk(tint) }}>{open ? "Hide" : "Open"}</Text>
              </Tap>
              {open && (
                <View style={{ paddingHorizontal: 14, paddingBottom: 14, paddingTop: 10, borderTopWidth: 1, borderTopColor: t.appSurface.lineSoft, gap: 8 }}>
                  {c.summary && (
                    <Text style={s.small}>
                      Total {c.summary.sum} across {c.summary.count} subject{c.summary.count === 1 ? "" : "s"}
                      {c.gradingSchemeName ? ` (${c.gradingSchemeName})` : ""}.
                    </Text>
                  )}
                  {c.cbe.length > 0 && (
                    <View style={{ gap: 4 }}>
                      <Text style={s.eyebrow}>CBE LEARNING AREAS</Text>
                      {c.cbe.map((row, i) => (
                        <Text key={i} style={s.small}>
                          <Text style={{ fontWeight: "600", color: t.appSurface.ink }}>{row.title}</Text>: {row.levelCode} ({row.points} pts)
                          {row.feedback ? ` — ${row.feedback}` : ""}
                        </Text>
                      ))}
                    </View>
                  )}
                  {c.competencies.length > 0 && (
                    <View style={{ gap: 4 }}>
                      <Text style={s.eyebrow}>COMPETENCIES & VALUES</Text>
                      {c.competencies.map((comp, i) => (
                        <Text key={i} style={s.small}>{comp.item}: {comp.levelCode}</Text>
                      ))}
                    </View>
                  )}
                </View>
              )}
            </View>
          );
        })}
      </>
    );
  }

  if (!cards?.length) return null;

  return (
    <>
      <Text style={[s.h2, { marginTop: 20, marginBottom: 8 }]}>Report cards</Text>
      {cards.map((c) => {
        const open = c.id === openId;
        const { mean, grade } = c.data.summary;
        return (
          <View key={c.id} style={[s.card, { marginBottom: 8, padding: 0 }]}>
            <Tap
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              onPress={() => { setOpenId(open ? null : c.id); setPdfError(null); }}
              style={{ minHeight: 56, padding: 14, flexDirection: "row", alignItems: "center", gap: 10 }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 14.5, fontWeight: "600", color: t.appSurface.ink }}>{c.data.term.name}</Text>
                <Text style={s.faint}>{c.data.learner.className}{mean !== null ? ` · mean ${mean}%, ${grade}` : ""}</Text>
              </View>
              <Text style={{ fontSize: 13, fontWeight: "600", color: accentInk(tint) }}>{open ? "Hide" : "Open"}</Text>
            </Tap>
            {open && (
              <View style={{ paddingHorizontal: 14, paddingBottom: 14, borderTopWidth: 1, borderTopColor: t.appSurface.lineSoft }}>
                <Tap
                  accessibilityRole="button"
                  accessibilityLabel={`Open the ${c.data.term.name} report card as a PDF`}
                  disabled={making !== null}
                  onPress={() => void openPdf(c)}
                  style={{
                    minHeight: 44, marginTop: 12, borderRadius: 11, borderWidth: 1, borderColor: accentInk(tint),
                    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
                    opacity: making !== null && making !== c.id ? 0.5 : 1,
                  }}
                >
                  {making === c.id ? <ActivityIndicator color={accentInk(tint)} /> : <FileDown color={accentInk(tint)} size={17} />}
                  <Text style={{ fontSize: 14, fontWeight: "600", color: accentInk(tint) }}>{making === c.id ? "Preparing the PDF…" : "Open as PDF"}</Text>
                </Tap>
                {pdfError && <Text style={[s.small, { marginTop: 8, color: t.status.badText }]}>{pdfError}</Text>}
                <ReportCardBody card={c} signatures={signatures} />
              </View>
            )}
          </View>
        );
      })}
    </>
  );
}
