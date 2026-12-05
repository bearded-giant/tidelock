import { expect, it } from "vitest";
import { redactDiagnosticText } from "./diagnostic-redaction";

it.each([
  ["token=PRIVATE_TURN_TOKEN", "token=[redacted]"],
  ["agy refused the turn: token=PRIVATE_TURN_TOKEN", "agy refused the turn: token=[redacted]"],
  ["error: password=hunter2", "error: password=[redacted]"],
  ['failed: api_key="abc def"', 'failed: api_key="[redacted]"'],
  ["turn: 3, state: idle", "turn: 3, state: idle"],
])("redacts secret pairs even behind another key: %s", (text, expected) => {
  expect(redactDiagnosticText(text)).toBe(expected);
});
