import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { Check, Copy } from "lucide-react-native";
import { Button } from "./Button";
import { copyText } from "./copyText";

/** How long the button says "Copied" before it goes back to its label. */
const COPIED_MS = 2500;

/**
 * A secondary button that puts `text` on the clipboard. Once done it says "Copied" with a check mark for a moment, and tells
 * a screen reader (`copiedNotice`) because the change of label alone is silent. `text` is passed to the clipboard and
 * nowhere else: it is not logged, not part of the accessibility label and not kept after the press.
 */
export function CopyButton({ label, copiedNotice, text }: { label: string; copiedNotice: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  function copy() {
    copyText(text);
    setCopied(true);
    AccessibilityInfo.announceForAccessibility(copiedNotice);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return <Button variant="secondary" icon={copied ? Check : Copy} label={copied ? "Copied" : label} onPress={copy} />;
}
