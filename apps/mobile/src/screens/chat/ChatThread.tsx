import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, KeyboardAvoidingView, Linking, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { useNavigation, useRoute } from "@react-navigation/native";
import {
  CHAT_BODY_MAX, CHAT_OVERSIGHT_NOTICE, chatCapabilities, chatDayLabel, chatDraftBody, chatFileUrl, chatMimeForFile, chatRoleWord, fetchChatMessages, fetchConversationPeople,
  formatFileSize, groupMessagesByDay, markConversationRead, mergeMessage, onApi, pushChatMessage, removeUnsentChatFile, sendChatMessage,
  subscribeChatMessages, uploadChatBlob, uploadProblem, type ChatMessage, type ChatPerson, type Role,
} from "@figbloom/shared";
import { CallButtons } from "../../calls/CallButtons";
import { notifyChatRead } from "../../lib/chatUnread";
import { useChatSession } from "../../lib/chatSession";
import { AttachChoices } from "../../components/AttachChoices";
import { ANY_FILE, pickFile, readPickedFile, type FileSource, type PickedFile } from "../../lib/pickFile";
import { ChatAvatar } from "./ChatAvatar";
import { BackLink } from "../../ui/BackLink";
import { Tap } from "../../ui/Tap";
import { Eye } from "lucide-react-native";
import { useTheme } from "../../ui/ThemeContext";

interface ThreadParams {
  conversationId: string;
  /** The other person, for calling them. */
  otherId?: string;
  name: string;
  /** The other person's role, said under their name. */
  role?: Role;
  /** Said under the name instead of the role (an oversight thread has two people). */
  subtitle?: string;
  /** False once the pair may no longer talk: the thread stays readable but has no composer. */
  canReply: boolean;
  /** The office reading someone else's chat: no composer, no calls, nothing marked read, each bubble named. */
  oversight?: boolean;
  /** What the way back is called; "All chats" unless it says otherwise. */
  backLabel?: string;
}

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/**
 * One conversation: header, the messages by day, and the composer. A photo (taken now or from the gallery), a PDF or another
 * document can be sent; files in a chat open in the phone's viewer. In oversight, the school's office reads someone else's
 * chat without being in it (as the web's does): every message is on the left under its sender's name, and there is no composer.
 */
export function ChatThread({ tint }: { tint: string }) {
  const { t, s, accentInk } = useTheme();
  const nav = useNavigation<any>();
  const { conversationId, otherId, name, role, subtitle, canReply, oversight = false, backLabel } = useRoute<any>().params as ThreadParams;
  const session = useChatSession();
  const myId = session?.profileId ?? null;
  const [messages, setMessages] = useState<ChatMessage[] | null>(null);
  const [people, setPeople] = useState<ChatPerson[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [file, setFile] = useState<PickedFile | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const scroll = useRef<ScrollView>(null);

  // Marks the thread read, then lets the badges catch up.
  const markRead = useRef(() => {});
  markRead.current = () => { void markConversationRead(conversationId).then(notifyChatRead).catch(() => {}); };

  useEffect(() => {
    if (!myId) return;
    let alive = true;
    setMessages(null);
    setError(null);
    // Whose message is whose, for the names on an oversight thread. A failure only leaves the names as "Former member".
    if (oversight) fetchConversationPeople(conversationId).then((p) => { if (alive) setPeople(p); }).catch(() => {});
    fetchChatMessages(conversationId)
      .then((m) => { if (!alive) return; setMessages(m); if (!oversight) markRead.current(); })
      .catch((err: unknown) => { if (alive) setError(err instanceof Error ? err.message : "Could not load this chat."); });
    const unsubscribe = subscribeChatMessages({ conversationId }, (m) => {
      if (!alive) return;
      setMessages((ms) => (ms ? mergeMessage(ms, m) : ms));
      // Reading it as it arrives: it never counts as unread. Reading someone else's chat marks nothing read for them.
      if (!oversight && m.senderId !== myId) markRead.current();
    });
    return () => { alive = false; unsubscribe(); };
  }, [conversationId, myId, oversight]);

  async function chooseFile(source: FileSource) {
    setAttachOpen(false);
    setSendError(null);
    try {
      const picked = await pickFile(source, ANY_FILE);
      if (!picked) return;
      const problem = uploadProblem(picked) ?? (chatMimeForFile({ name: picked.name, type: picked.mimeType }) ? null : "That kind of file can not be sent in a chat.");
      if (problem) { setSendError(problem); return; }
      setFile(picked);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Could not add that file.");
    }
  }

  async function send() {
    const body = chatDraftBody(draft);
    if ((!body && !file) || sending || !session) return;
    setSending(true);
    setSendError(null);
    let uploaded: string | null = null;
    try {
      const attached = file ? await uploadChatBlob(session.tenantId, conversationId, await readPickedFile(file)) : undefined;
      uploaded = attached?.path ?? null;
      const sent = await sendChatMessage(conversationId, body, attached);
      uploaded = null;
      setMessages((ms) => mergeMessage(ms ?? [], sent));
      setDraft("");
      setFile(null);
      void pushChatMessage(sent.id);
    } catch (err) {
      // Nothing half-sent: a file that went up without its message comes back out.
      if (uploaded) await removeUnsentChatFile(uploaded).catch(() => {});
      setSendError(err instanceof Error ? `Could not send: ${err.message}` : "Could not send.");
    } finally {
      setSending(false);
    }
  }

  const canSend = !sending && (!!chatDraftBody(draft) || !!file);

  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={[s.header, { backgroundColor: tint }]}>
        <BackLink label={backLabel ?? "All chats"} onPress={() => nav.goBack()} />
        <View style={[s.row, { gap: 10 }]}>
          <ChatAvatar id={conversationId} name={name} size={36} />
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={s.headerTitle}>{name}</Text>
            <Text style={s.headerSub}>{subtitle ?? (role ? chatRoleWord(role) : "")}</Text>
          </View>
          {!oversight && canReply && !!otherId && <CallButtons otherId={otherId} name={name} />}
        </View>
      </View>

      {chatCapabilities().oversight && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 16, paddingVertical: 6, backgroundColor: t.appSurface.shell }}>
          <Eye size={13} color={t.appSurface.inkFaint} />
          <Text style={[s.faint, { flex: 1 }]}>{CHAT_OVERSIGHT_NOTICE}</Text>
        </View>
      )}

      {error ? (
        <Text style={[s.small, { color: t.status.warnInk, padding: 16 }]}>Could not load this chat: {error}</Text>
      ) : !messages ? (
        <ActivityIndicator color={accentInk(tint)} style={{ marginTop: 40 }} />
      ) : (
        <ScrollView
          ref={scroll}
          contentContainerStyle={{ padding: 16, flexGrow: 1 }}
          onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
          keyboardShouldPersistTaps="handled"
        >
          {messages.length === 0 ? (
            <Text style={[s.small, { textAlign: "center", marginTop: 40 }]}>{oversight ? "No messages in this chat." : "No messages yet. Say hello."}</Text>
          ) : (
            groupMessagesByDay(messages).map((g) => (
              <View key={g.day}>
                <Text style={[s.eyebrow, { textAlign: "center", marginVertical: 12 }]}>{chatDayLabel(g.day).toUpperCase()}</Text>
                {g.messages.map((m) => {
                  const mine = !oversight && m.senderId === myId;
                  return (
                    <View key={m.id} style={{ marginBottom: 8, flexDirection: "row", justifyContent: mine ? "flex-end" : "flex-start" }}>
                      <View style={{ maxWidth: "82%", borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: mine ? tint : t.appSurface.lineSoft }}>
                        {oversight && <Text style={{ marginBottom: 2, fontSize: 11, fontWeight: "700", color: t.appSurface.inkMuted }}>{people.find((p) => p.profileId === m.senderId)?.name ?? "Former member"}</Text>}
                        {!!m.filePath && <ChatFile message={m} mine={mine} />}
                        {!!m.body && <Text selectable style={{ fontSize: 14.5, lineHeight: 21, color: mine ? "#fff" : t.appSurface.ink }}>{m.body}</Text>}
                        <Text style={{ marginTop: 2, fontSize: 10.5, textAlign: "right", color: mine ? "rgba(255,255,255,0.7)" : t.appSurface.inkFaint }}>{time(m.createdAt)}</Text>
                      </View>
                    </View>
                  );
                })}
              </View>
            ))
          )}
        </ScrollView>
      )}

      {oversight ? (
        <Text style={[s.small, { borderTopWidth: 1, borderTopColor: t.appSurface.line, backgroundColor: t.appSurface.card, padding: 14 }]}>
          You are reading this chat as the school's administrator. You can't reply to it.
        </Text>
      ) : canReply ? (
        <View style={{ borderTopWidth: 1, borderTopColor: t.appSurface.line, backgroundColor: t.appSurface.card, padding: 10 }}>
          {!!sendError && <Text style={{ fontSize: 12, color: t.status.warnInk, marginBottom: 6 }}>{sendError}</Text>}
          {file && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <Text numberOfLines={1} style={[s.small, { flex: 1, color: t.appSurface.ink }]}>📎 {file.name}{file.sizeBytes ? ` · ${formatFileSize(file.sizeBytes)}` : ""}</Text>
              <Tap accessibilityRole="button" disabled={sending} onPress={() => setFile(null)} style={{ minHeight: 36, justifyContent: "center" }}>
                <Text style={{ fontSize: 13, fontWeight: "600", color: t.status.warnInk }}>Remove</Text>
              </Tap>
            </View>
          )}
          {attachOpen && !file && (
            <View style={{ marginBottom: 8 }}>
              <AttachChoices disabled={sending} onChoose={(source) => void chooseFile(source)} />
            </View>
          )}
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
            {!onApi() && (
              <Tap
                accessibilityRole="button"
                accessibilityLabel="Attach a file"
                accessibilityState={{ expanded: attachOpen }}
                disabled={sending}
                onPress={() => setAttachOpen((open) => !open)}
                style={{ width: 44, minHeight: 44, borderRadius: 14, borderWidth: 1, borderColor: t.appSurface.line, alignItems: "center", justifyContent: "center", opacity: sending ? 0.5 : 1 }}
              >
                <Text style={{ color: t.appSurface.ink, fontSize: 18 }}>📎</Text>
              </Tap>
            )}
            <TextInput
              value={draft}
              onChangeText={setDraft}
              multiline
              maxLength={CHAT_BODY_MAX}
              editable={!sending}
              placeholder="Write a message"
              placeholderTextColor={t.appSurface.inkFaint}
              accessibilityLabel="Message"
              style={{ flex: 1, maxHeight: 120, minHeight: 44, borderWidth: 1, borderColor: t.appSurface.line, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14.5, color: t.appSurface.ink }}
            />
            <Tap
              accessibilityRole="button"
              accessibilityLabel="Send"
              disabled={!canSend}
              onPress={() => void send()}
              style={{ minHeight: 44, paddingHorizontal: 18, borderRadius: 14, backgroundColor: tint, alignItems: "center", justifyContent: "center", opacity: canSend ? 1 : 0.5 }}
            >
              {sending ? <ActivityIndicator color="#fff" /> : <Text style={{ color: "#fff", fontWeight: "700" }}>Send</Text>}
            </Tap>
          </View>
        </View>
      ) : (
        <Text style={[s.small, { borderTopWidth: 1, borderTopColor: t.appSurface.line, backgroundColor: t.appSurface.card, padding: 14 }]}>
          You can read this chat but can no longer reply: the school has changed who teaches this learner.
        </Text>
      )}
    </KeyboardAvoidingView>
  );
}

/** A file in a message opens through a short-lived signed link, in whatever the phone uses for it. */
function ChatFile({ message, mine }: { message: ChatMessage; mine: boolean }) {
  const { t } = useTheme();
  const [failed, setFailed] = useState(false);
  const isImage = !!message.mimeType?.startsWith("image/");
  const [src, setSrc] = useState<string | null>(null);
  // A photo shows in the message; the signed link lasts an hour, longer than the screen stays open.
  useEffect(() => {
    if (!isImage || !message.filePath) return;
    let alive = true;
    chatFileUrl(message.filePath).then((u) => { if (alive) setSrc(u); }).catch(() => {});
    return () => { alive = false; };
  }, [isImage, message.filePath]);
  async function open() {
    if (!message.filePath) return;
    setFailed(false);
    try {
      await Linking.openURL(await chatFileUrl(message.filePath, message.fileName ?? undefined));
    } catch {
      setFailed(true);
    }
  }
  if (isImage && src) {
    return (
      <Tap accessibilityRole="link" accessibilityLabel={`Open ${message.fileName ?? "photo"}`} onPress={() => void open()} style={{ marginBottom: 4 }}>
        <Image source={{ uri: src }} accessibilityIgnoresInvertColors style={{ width: 220, height: 160, borderRadius: 10, backgroundColor: "rgba(0,0,0,0.06)" }} resizeMode="cover" />
      </Tap>
    );
  }
  return (
    <Tap accessibilityRole="link" accessibilityLabel={`Open ${message.fileName ?? "file"}`} onPress={() => void open()} style={{ minHeight: 40, marginBottom: 4, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 6, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: mine ? "rgba(255,255,255,0.15)" : "#fff" }}>
      <Text style={{ color: t.appSurface.ink }}>📎</Text>
      <View style={{ flexShrink: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: mine ? "#fff" : t.appSurface.ink }}>{message.fileName}</Text>
        <Text style={{ fontSize: 11, color: failed ? t.status.warnInk : mine ? "rgba(255,255,255,0.7)" : t.appSurface.inkFaint }}>
          {failed ? "Could not open it. Check your connection." : message.sizeBytes != null ? formatFileSize(message.sizeBytes) : "File"}
        </Text>
      </View>
    </Tap>
  );
}
