import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../direct-ebay-bridge.js", import.meta.url), "utf8");
const checkStart = source.indexOf("  async function checkSavedTask(");
const checkEnd = source.indexOf("  async function pollDraftTask(", checkStart);
const createStart = source.indexOf("  async function createSellerHubDraftFromButton(");
const createEnd = source.indexOf("  async function syncExistingSellerHubDraft(", createStart);
assert.ok(checkStart >= 0 && checkEnd > checkStart && createStart >= 0 && createEnd > createStart);
const handlers = source.slice(checkStart, checkEnd) + source.slice(createStart, createEnd);

function setup(statusResponse, options = {}) {
  const actions = [];
  const statuses = [];
  let saved = options.noSaved ? null : { taskId: "task-existing", sku: "AMZ-B0BWND9WBR" };
  const context = {
    state: { product: options.noProduct ? null : { asin: "B0BWND9WBR" }, designerRunning: Boolean(options.designerRunning) },
    safeDraftPayload: () => ({ data: { sku: "AMZ-B0BWND9WBR", categoryId: options.noCategory ? "" : "1234" } }),
    validateDraftInput: () => options.validationError || "",
    savedDraftTask: () => saved,
    forgetDraftTask: () => { saved = null; },
    readSellerSession: async () => "session",
    feedTaskLookup: (_p, taskId, sku) => ({ taskId, sku }),
    requestSellerAction: async (_s, action) => {
      actions.push(action);
      return action === "draft-status" ? statusResponse : { ok: true, body: { taskId: "new-task" } };
    },
    rememberDraftTask: (_payload, body) => { saved = { taskId: body.taskId, sku: "AMZ-B0BWND9WBR" }; },
    pollDraftTask: async () => null,
    statusTextFromTask: () => "Status geprüft",
    setStatus: (message, level) => statuses.push({ message, level }),
  };
  vm.runInNewContext(handlers + "\nthis.run = createSellerHubDraftFromButton", context);
  return { context, actions, statuses, getSaved: () => saved };
}

for (const status of [404, 500]) {
  test(`HTTP ${status} beim Taskstatus bewahrt Task und erstellt keinen neuen Entwurf`, async () => {
    const { context, actions, statuses, getSaved } = setup({ ok: false, status, body: {} });
    await context.run();
    await context.run();
    assert.deepEqual(actions, ["draft-status", "draft-status"]);
    assert.equal(getSaved().taskId, "task-existing");
    assert.match(statuses.at(-1).message, /kein neuer Entwurf/);
  });
}

test("vorhandener oder noch laufender Task wird wiederverwendet", async () => {
  const { context, actions } = setup({ ok: true, body: { complete: false } });
  await context.run();
  assert.deepEqual(actions, ["draft-status"]);
});

test("nach eindeutig fehlgeschlagenem Task ist ein neuer Versuch möglich", async () => {
  const { context, actions } = setup({ ok: true, body: { complete: true, failureCount: 1, successCount: 0 } });
  await context.run();
  assert.deepEqual(actions, ["draft-status", "create-draft"]);
});


test("invalid draft fails local validation before any seller request", async () => {
  const { context, actions, statuses } = setup(null, { noSaved: true, validationError: "Inhalts-/Rechteprüfung bestätigen" });
  await context.run();
  assert.deepEqual(actions, []);
  assert.match(statuses.at(-1).message, /Inhalts-\/Rechteprüfung/);
});

test("simultaneous draft clicks submit only one create request", async () => {
  const { context, actions } = setup(null, { noSaved: true });
  await Promise.all([context.run(), context.run()]);
  assert.deepEqual(actions, ["create-draft"]);
});

test("valid new draft still submits once", async () => {
  const { context, actions, getSaved } = setup(null, { noSaved: true });
  await context.run();
  assert.deepEqual(actions, ["create-draft"]);
  assert.equal(getSaved().taskId, "new-task");
});


test("empty popup reports missing Amazon import instead of missing category", async () => {
  const { context, actions, statuses } = setup(null, { noSaved: true, noProduct: true, noCategory: true });
  await context.run();
  assert.deepEqual(actions, []);
  assert.match(statuses.at(-1).message, /Amazon-Produkt importieren/);
});

test("draft action during automatic designer does not send an incomplete payload", async () => {
  const { context, actions, statuses } = setup(null, { noSaved: true, designerRunning: true });
  await context.run();
  assert.deepEqual(actions, []);
  assert.match(statuses.at(-1).message, /Listing Designer/);
});

test("loaded product without category receives actionable category guidance", async () => {
  const { context, actions, statuses } = setup(null, { noSaved: true, noCategory: true });
  await context.run();
  assert.deepEqual(actions, []);
  assert.match(statuses.at(-1).message, /Kategorie.*suchen.*übernehmen/i);
});
