"use client";

import { useSyncExternalStore } from "react";

// What was typed in New job and Edit and not sent yet. Kept outside the forms, so closing one, opening
// another card, leaving the page or reloading it loses nothing. In sessionStorage: it lasts as long as
// the tab, and two tabs don't write over each other's.

const STORAGE = "panel_drafts";

/** `owner` is who typed it, by email: the next person to sign in here must not see it. */
type Draft = { owner: string; id: string; name: string; value: unknown };

/** By `keyOf`. Null until first asked for. */
let drafts: Map<string, Draft> | null = null;
const listeners = new Set<() => void>();
const keyOf = (owner: string, id: string) => `${owner} ${id}`;

function all() {
  if (drafts) return drafts;
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE) ?? "[]") as Draft[];
    drafts = new Map(stored.map((d) => [keyOf(d.owner, d.id), d]));
  } catch {
    drafts = new Map();
  }
  return drafts;
}

function changed() {
  try {
    sessionStorage.setItem(STORAGE, JSON.stringify([...all().values()]));
  } catch {
    // Storage is blocked or full: the drafts still last until the page reloads.
  }
  listeners.forEach((l) => l());
}

export const readDraft = <T>(owner: string, id: string) => (all().get(keyOf(owner, id))?.value ?? null) as T | null;

/** Keeps a draft, called `name` in the sign-out question. */
export function keepDraft(owner: string, id: string, name: string, value: unknown) {
  all().set(keyOf(owner, id), { owner, id, name, value });
  changed();
}

export function dropDraft(owner: string, id: string) {
  if (all().delete(keyOf(owner, id))) changed();
}

/** For signing out, which says they will be lost. */
export function dropAllDrafts() {
  all().clear();
  changed();
}

export const draftNames = (owner: string) => [...all().values()].filter((d) => d.owner === owner).map((d) => d.name);

const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

/** False on the server and while hydrating. */
export const useHasDraft = (owner: string, id: string) =>
  useSyncExternalStore(
    subscribe,
    () => all().has(keyOf(owner, id)),
    () => false,
  );
