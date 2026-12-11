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


// Execute the actual existing task persistence helpers. The original task
// record lost every non-CSV field as soon as the popup closed.
const recordStart=source.indexOf('  function sourceKey(');
const recordEnd=source.indexOf('  // Kept only in this popup session.',recordStart);
assert.ok(recordStart>=0 && recordEnd>recordStart);
function completionFixture() {
  const values = new Map();
  const ctx={
    URL, Date, DRAFT_TASKS_STORAGE_KEY:'fixture-draft-tasks',
    localStorage:{getItem:key=>values.get(key),setItem:(key,value)=>values.set(key,value)},
    state:{product:{asin:'B095T4X6Z3'},ebaySetup:{
      fulfillmentPolicies:[{id:'ship-1',name:'Fixture shipping'}],
      paymentPolicies:[{id:'pay-1',name:'Fixture payment'}],
      returnPolicies:[{id:'ret-1',name:'Fixture returns'}],
      locations:[{merchantLocationKey:'loc-1',city:'Fixture City',postalCode:'12345',country:'DE'}]
    }}
  };
  vm.runInNewContext(source.slice(recordStart,recordEnd)+'\nthis.remember=rememberDraftTask;this.read=readDraftTasks;',ctx);
  const payload={sku:'AMZ-B095T4X6Z3',sourceProductId:'amazon:B095T4X6Z3',categoryId:'1234',categoryName:'Trinkwassersprudler',itemSpecifics:{Modell:['SodaStream DUO'],Marke:['SodaStream']},fulfillmentPolicyId:'ship-1',paymentPolicyId:'pay-1',returnPolicyId:'ret-1',merchantLocationKey:'loc-1',session:'not for persistence'};
  return {ctx,payload,record:()=>JSON.parse(JSON.stringify(ctx.read()['amazon:B095T4X6Z3']))};
}

test('existing draft task retains non-CSV completion data bound to exact source and task',()=>{
  const {ctx,payload,record}=completionFixture();
  ctx.remember(payload,{taskId:'feed-fixture',sku:payload.sku});
  const completion=record().completion;
  assert.equal(completion.sku,payload.sku);
  assert.equal(completion.categoryId,'1234');
  assert.deepEqual(completion.itemSpecifics.Modell,['SodaStream DUO']);
  assert.equal(completion.policies.fulfillment.name,'Fixture shipping');
  assert.equal(completion.policies.return.name,'Fixture returns');
  assert.equal(completion.location.postalCode,'12345');
  assert.equal(completion.location.dispatchVerified,false);
  assert.equal(JSON.stringify(record()).includes('not for persistence'),false);
});

test('read-only recovery of the same task retains completion data, conflicting SKU cannot replace it',()=>{
  const {ctx,payload,record}=completionFixture();
  ctx.remember(payload,{taskId:'feed-fixture',sku:payload.sku});
  const before=record().completion;
  ctx.remember({sku:payload.sku,sourceProductId:payload.sourceProductId},{taskId:'feed-fixture',sku:payload.sku});
  assert.deepEqual(record().completion,before);
  ctx.remember(payload,{taskId:'wrong-task',sku:'AMZ-B0BWND9WBR'});
  assert.equal(record().taskId,'feed-fixture');
  assert.deepEqual(record().completion,before);
});

test('new task never inherits a different task completion snapshot',()=>{
  const {ctx,payload,record}=completionFixture();
  ctx.remember(payload,{taskId:'feed-fixture',sku:payload.sku});
  ctx.remember({sku:payload.sku,sourceProductId:payload.sourceProductId},{taskId:'other-task',sku:payload.sku});
  assert.equal(record().taskId,'other-task');
  assert.equal(record().completion,undefined);
});
