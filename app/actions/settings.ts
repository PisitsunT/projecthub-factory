"use server";

import { db } from "@/db/client";
import { machines } from "@/db/schema";
import { panelUser } from "@/lib/auth/server";
import { reportedHarnesses } from "@/lib/machine";
import { saveSettings as save, writeSettings, type SettingsInput } from "@/lib/settings";

export async function saveSettings(input: SettingsInput) {
  return save(
    {
      user: panelUser,
      harnesses: async () => reportedHarnesses(await db.select().from(machines), Date.now()),
      save: (choice, by) => writeSettings(db, choice, by, new Date()),
    },
    input,
  );
}
