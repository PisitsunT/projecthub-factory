import "./test-guard";
import assert from "node:assert/strict";
import { returnTo, signInPath, taskOf } from "../lib/auth/return-to";

for (const page of ["/", "/machines", "/tasks/TASK-14", "/?view=board&task=TASK-14", "/settings?section=slack", "/authors", "/apiary"]) {
  assert.equal(returnTo(page), page, `${page} is the panel's own`);
}
for (const other of [undefined, null, 7, ["/machines"], "", "machines", "https://evil.example", "//evil.example", "/\\evil.example", "/\t/evil.example", "/\n/evil.example", "/x/..//evil.example", "/./\\evil.example", "javascript:alert(1)", "/auth/sign-in", "/auth/sign-in?to=/auth/sign-in", "/auth", "/api/auth/sign-out", "/x/../api/live/runs"]) {
  assert.equal(returnTo(other), "/", `${JSON.stringify(other)} leads to the jobs page`);
}
assert.equal(returnTo("/machines?_rsc=abc"), "/machines", "Next's own parameter is dropped");

assert.equal(signInPath("/"), "/auth/sign-in");
assert.equal(signInPath("//evil.example"), "/auth/sign-in");
const back = signInPath("/?view=board&task=TASK-14");
assert.equal(new URL(back, "http://x").searchParams.get("to"), "/?view=board&task=TASK-14", "the page survives its own parameters");

assert.equal(taskOf("/tasks/TASK-14"), "TASK-14");
assert.equal(taskOf("/?view=board&task=FD-6"), "FD-6");
for (const none of ["/", "/machines", "/tasks/call-me-now", "/tasks/%3Cb%3E-1", "https://evil.example/tasks/TASK-14"]) {
  assert.equal(taskOf(none), undefined, `${none} names no task`);
}

console.log("return-to regressions passed");
process.exit(0);
