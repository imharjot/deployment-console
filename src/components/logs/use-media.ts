"use client";
// What the log view asks of its surroundings in JS, not just CSS.
import { useEffect, useRef, useState } from "react";
import { useMediaQuery } from "../motion";

// Below Tailwind's md. Row height, the time format and sideways scrolling feed the list's arithmetic, and the common values
// open over the lines instead of beside them.
export const useNarrow = () => useMediaQuery("(max-width: 767.98px)");

// A value that follows `value` at most once per `ms`: at once when it has been quiet, and with the latest value at the end of
// a burst. A debounce would freeze for as long as a busy stream keeps changing.
export function useThrottled<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const wait = Math.max(0, last.current + ms - Date.now());
    const t = setTimeout(() => {
      last.current = Date.now();
      setOut(value);
    }, wait);
    return () => clearTimeout(t);
  }, [value, ms]);
  return out;
}
