import assert from "node:assert/strict";
import test from "node:test";
import { viewerErrorAdvice } from "./viewer-errors.ts";

test("viewer startup errors name the failure and the next action", () => {
  assert.match(viewerErrorAdvice("no review-relay binary found").action, /install|Binary path/);
  assert.match(viewerErrorAdvice("fatal: not a git repository").title, /repository/);
  assert.match(viewerErrorAdvice("the viewer printed no URL").title, /did not start/);
  assert.match(viewerErrorAdvice("no answer from review.viewer.page in 20 s").title, /timed out/);
});

test("an asset-layout error is explicit and never suggests rendering a partial page", () => {
  const advice = viewerErrorAdvice("the viewer page names unknown files: new.css");
  assert.match(advice.title, /unsupported asset layout/);
  assert.match(advice.action, /will not render a partial page/);
});
