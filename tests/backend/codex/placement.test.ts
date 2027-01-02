import { expect, test } from "bun:test";
import { makeDefaultProfile, normalizeProfile } from "../../../src/shared/profile";
import { codexEntryPlacement } from "../../../src/backend/codex/sync";
test("codex defaults preserve keyword activation and the lorebook bucket", () => {
 const p = makeDefaultProfile("p", "test");
 expect(codexEntryPlacement(p, false)).toEqual({ constant: false, vectorized: false, position: 0, depth: 0, role: "assistant" });
 expect(codexEntryPlacement(p, true).constant).toBe(true);
});
test("constant and depth settings survive profile normalization and repeated sync projections", () => {
 const p = normalizeProfile({ ...makeDefaultProfile("p", "test"), codexActivationMode: "always", codexInjectionPosition: "depth", codexInjectionDepth: 6 })!;
 expect(codexEntryPlacement(p, false)).toEqual({ constant: true, vectorized: false, position: 4, depth: 6, role: "assistant" });
 expect(codexEntryPlacement({ ...p, codexInjectionPosition: "after_history" }, false).depth).toBe(0);
});

test("after main uses host position 1 and Codex timeout is independent of Books", () => {
  const p = normalizeProfile({ ...makeDefaultProfile("p", "test"), codexInjectionPosition: "lorebook_after", codexRoundTimeoutSecs: 300 })!;
  expect(codexEntryPlacement(p, false)).toMatchObject({ position: 1, depth: 0, role: "assistant" });
  expect(p.codexRoundTimeoutSecs).toBe(300);
  expect(p.ttftTimeoutSecs).toBe(60);
  expect(makeDefaultProfile("p", "test").codexRoundTimeoutSecs).toBe(0);
});
