// Fixture labels include legacy "QA " and "QA-" and numbered runs such as "QA3-".
export const qaFixturePattern = "^qa[0-9]*(-|\\s)";
const fixture = new RegExp(qaFixturePattern, "i");

export function isQaFixture(value) {
  return fixture.test(value || "");
}

export function isQaPatient(user) {
  return user?.role === "patient" && /^test(?:\.|@)/.test(user.email || "") &&
    user.email.endsWith("@mahaveer.test");
}
