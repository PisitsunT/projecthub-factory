"use client";

import { useEffect, useRef } from "react";
import { draftNames } from "./drafts";

type Check = () => boolean;

/** What is open on the page, by the name the sign-out question calls it. */
const forms = new Map<symbol, { name: string; changed: Check }>();

/** Has signing out ask first while the form holds something not saved. `changed` is only asked then, so a form need not render on each key. */
export function useUnsaved(name: string, changed: Check) {
  const latest = useRef(changed);
  useEffect(() => {
    latest.current = changed;
  });
  useEffect(() => {
    const id = Symbol(name);
    forms.set(id, { name, changed: () => latest.current() });
    return () => {
      forms.delete(id);
    };
  }, [name]);
}

/** The names of the forms with something not saved, and of the drafts `me` left, which may be from another page. */
export const unsavedForms = (me: string) => [...new Set([...[...forms.values()].filter((f) => f.changed()).map((f) => f.name), ...draftNames(me)])];
