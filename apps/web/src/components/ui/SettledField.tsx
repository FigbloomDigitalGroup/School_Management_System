import { useEffect, useRef, useState, type ComponentProps } from "react";
import { TextField } from "./Field";

/**
 * A box that filters something: what is typed shows at once, and `onSettled` hears it a moment after the last key, or when the box is left, not for
 * every letter of a word or every figure of a year. When `value` changes from outside (the filters are cleared), the box follows it.
 */
export function SettledField({ value, onSettled, ...field }: Omit<ComponentProps<typeof TextField>, "value" | "onChange"> & { value: string; onSettled: (text: string) => void }) {
  const [typed, setTyped] = useState(value);
  const asked = useRef(value);
  const settle = useRef(onSettled);
  settle.current = onSettled;

  useEffect(() => {
    if (value === asked.current) return;
    asked.current = value;
    setTyped(value);
  }, [value]);

  // the latest text, once: a second call for the same text says nothing
  const say = (text: string) => {
    if (text === asked.current) return;
    asked.current = text;
    settle.current(text);
  };

  useEffect(() => {
    const text = typed.trim();
    if (text === asked.current) return;
    const timer = setTimeout(() => say(text), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  // on leaving, at once: the next box (the second of two dates) starts from what this one says
  return <TextField {...field} value={typed} onChange={(e) => setTyped(e.target.value)} onBlur={() => say(typed.trim())} />;
}
