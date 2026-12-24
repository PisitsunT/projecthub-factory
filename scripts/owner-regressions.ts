import "./test-guard";
import assert from "node:assert/strict";
import { isAllowlisted, isConfiguredAdmin } from "../lib/auth/owner";

const ADMIN = "admin@example.com";

assert.equal(isAllowlisted(ADMIN, ""), false, "an empty allowlist denies everyone");
assert.equal(isAllowlisted(ADMIN, " , ,"), false, "an allowlist of blanks denies everyone");
assert.equal(isAllowlisted("", " , ,"), false, "an empty email never matches a blank entry");
assert.equal(isAllowlisted(ADMIN, "someone@example.com"), false, "an email missing from the allowlist is denied");
assert.equal(isAllowlisted(null, ADMIN), false, "a missing email is denied");
assert.equal(isAllowlisted(ADMIN, ADMIN), true);
assert.equal(isAllowlisted("Admin@Example.COM", "admin@EXAMPLE.com"), true, "matching ignores case");
assert.equal(isAllowlisted(ADMIN, " other@example.com ,  admin@example.com  "), true, "entries are trimmed");
assert.equal(isAllowlisted("admin@example.com.evil", ADMIN), false, "a suffix does not match");

assert.equal(isConfiguredAdmin({ email: ADMIN, emailVerified: true }, ADMIN), true, "a verified allowlisted account is an admin");
assert.equal(isConfiguredAdmin({ email: ADMIN, emailVerified: false }, ADMIN), false, "an unverified allowlisted account is not");
assert.equal(
  isConfiguredAdmin({ email: ADMIN } as unknown as { email: string; emailVerified: boolean }, ADMIN),
  false,
  "a session without the verified flag is not",
);
assert.equal(isConfiguredAdmin({ email: "stranger@example.com", emailVerified: true }, ADMIN), false, "verification does not stand in for the allowlist");
assert.equal(isConfiguredAdmin(null, ADMIN), false, "no session is not");

const withEnv = (admins: string | undefined, owners: string | undefined) => {
  for (const [name, value] of [["FACTORY_ADMIN_EMAILS", admins], ["FACTORY_OWNER_EMAILS", owners]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return isConfiguredAdmin({ email: ADMIN, emailVerified: true });
};
assert.equal(withEnv(ADMIN, undefined), true, "the default allowlist is FACTORY_ADMIN_EMAILS");
assert.equal(withEnv(undefined, ADMIN), true, "a deployment from before admins has the older name");
assert.equal(withEnv("", ADMIN), true, "an empty one counts as not set");
assert.equal(withEnv("other@example.com", ADMIN), false, "with both set, only the new one counts");
assert.equal(withEnv(undefined, undefined), false, "with neither, nobody is an admin");

console.log("owner regressions passed");
