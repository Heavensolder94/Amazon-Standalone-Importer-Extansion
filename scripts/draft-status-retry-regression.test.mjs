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


// Execute the same function Chrome injects into a draft tab. These are
// controlled DOM fixtures, not a live Seller Hub mutation.
const fillStart=source.indexOf('  async function completeOpenDraft(');
const fillEnd=source.indexOf('  function completionTaskForSku(',fillStart);
const buttonEnd=source.indexOf('  function openSellerHubDrafts(',fillEnd);
assert.ok(fillStart>=0 && fillEnd>fillStart && buttonEnd>fillEnd);
class FixtureNode {
  constructor(tag, label='', value='', attrs={}) {
    this.tagName=tag;this.textContent='';this.innerText='';
    this.isConnected=true;this.children=[];this.parentElement=null;
    this.labels=[];this.attrs={...attrs,...(label?{'aria-label':label}:{})};
    this._value=value;this.events=[];this.clicked=0;
    this.type='text';
  }
  get value(){return this._value;}
  set value(v){this._value=String(v);}
  getAttribute(k){return this.attrs[k]??null;}
  closest(){return null;}
  append(...children){for(const node of children){node.parentElement=this;this.children.push(node);}return this;}
  contains(node){return this===node||this.children.some(child=>child.contains(node));}
  dispatchEvent(event){this.events.push(event.type);}
  click(){this.clicked++;}
  querySelectorAll(selector){
    const descendants=this.children.flatMap(n=>[n,...n.querySelectorAll('*')]);
    if(selector==='*')return descendants;
    if(selector.startsWith('input:not'))return descendants.filter(n=>['INPUT','SELECT','TEXTAREA'].includes(n.tagName)||n.attrs.role==='combobox'||n.attrs['aria-haspopup']==='listbox');
    return descendants.filter(n=>selector.split(',').some(s=>{
      s=s.trim();if(s.startsWith('['))return s==='[role="dialog"]'?n.attrs.role==='dialog':s==='[role="option"]'?n.attrs.role==='option':false;
      return n.tagName===s.toUpperCase();
    }));
  }
}
class FixtureInput extends FixtureNode {
  constructor(label,value=''){super('INPUT',label,value);}
  get value(){return this._value;}
  set value(v){this._value=String(v);}
}
class FixtureSelect extends FixtureNode{
  constructor(label,value='',options=[]){super('SELECT',label,value);this.options=options.map(([value,textContent])=>({value,textContent}));}
  get value(){return this._value;}
  set value(v){this._value=String(v);}
  get selectedOptions(){return this.options.filter(opt=>opt.value===this.value);}
}
function heading(name){const node=new FixtureNode('H2');node.textContent=name;node.innerText=name;return node;}
function draftDom({url='https://www.ebay.de/lstng?draftId=5271096420302&mode=AddItem',sku='AMZ-B095T4X6Z3',category='1234',existingModel='',location=false,duplicateSku=false,missingReturn=false,manufacturer=false,customShipping=false,selectedShipping=false,skuHelp=false,ambiguousSkuScope=false,unlabelledSku=false,realControls=false}={}){
  const skuField=new FixtureInput(skuHelp||unlabelledSku?'':'SKU',sku);
  const helpButton=new FixtureNode('BUTTON','Hilfe-Tipp zu Feld Bestandseinheit (SKU)');
  const skuHeading=new FixtureNode('DIV').append(helpButton);
  skuHeading.textContent='Bestandseinheit (SKU)';
  const skuScope=new FixtureNode('DIV').append(skuHeading,skuField);
  if(ambiguousSkuScope)skuScope.append(new FixtureInput('','AMZ-B0BWND9WBR'));
  const toggle=new FixtureInput('Bestandseinheit (SKU)','on');toggle.type='checkbox';toggle.attrs.type='checkbox';
  const categoryField=realControls?new FixtureNode('BUTTON','Trinkwassersprudler Artikelkategorie Erste Kategorie','',{name:'categoryId'}):new FixtureInput('Kategorie-ID',category);
  if(realControls)categoryField.textContent='Trinkwassersprudler';
  const ship=customShipping?new FixtureInput(''):new FixtureSelect('Versandbedingungen','',[['s1','Fixture shipping (0 Angebote)']]);
  const shipOption=new FixtureNode('DIV','','',{role:'option'});
  shipOption.textContent='Fixture shipping (0 Angebote)';shipOption.hidden=true;
  if(selectedShipping)shipOption.attrs['aria-selected']='true';
  if(customShipping){ship.attrs['aria-controls']='shipping-options';ship.click=()=>{ship.clicked++;shipOption.hidden=false;};shipOption.click=()=>{shipOption.clicked++;ship.value='Fixture shipping';shipOption.hidden=true;};}
  const shipList=new FixtureNode('DIV').append(shipOption);
  const shipScope=new FixtureNode('DIV').append(heading('Versandbedingungen'),ship,shipList);
  const returns=new FixtureSelect('Rücknahmebedingungen','',missingReturn?[['r2','Other return']]:[['r1','Fixture returns']]);
  const payment=new FixtureSelect('Zahlungsbedingungen','p1',[['p1','Existing payment'],['p2','Fixture payment']]);
  const model=realControls?new FixtureNode('BUTTON','Modell','',{name:'attributes.Modell'}):new FixtureInput('Modell',existingModel);
  const modelOption=new FixtureNode('LI');modelOption.textContent='SodaStream DUO';modelOption.hidden=true;
  const modelSearch=new FixtureInput('Suchen oder eigene Angaben machen. Suchergebnisse werden unten angezeigt');modelSearch.hidden=true;
  if(realControls){model.textContent=existingModel;model.click=()=>{model.clicked++;modelOption.hidden=false;modelSearch.hidden=false;};modelOption.click=()=>{modelOption.clicked++;model.textContent='SodaStream DUO';modelOption.hidden=true;modelSearch.hidden=true;};}
  const modelScope=new FixtureNode('DIV').append(model,modelSearch,modelOption);
  const brand=new FixtureInput('Marke','SodaStream');
  const unrelatedModel=new FixtureInput('Modell','');
  const aspectSection=new FixtureNode('SECTION').append(heading('Artikelmerkmale'),realControls?modelScope:model,brand);
  aspectSection.innerText='Artikelmerkmale Modell Marke';
  const save=new FixtureNode('BUTTON','Speichern');save.textContent='Speichern';
  const publish=new FixtureNode('BUTTON','Veröffentlichen');publish.textContent='Veröffentlichen';
  const body=new FixtureNode('BODY').append(skuHelp?skuScope:skuField,categoryField,customShipping?shipScope:ship,returns,payment,aspectSection,unrelatedModel,save,publish);
  if(skuHelp)body.append(toggle);
  if(duplicateSku)body.append(new FixtureInput('SKU','AMZ-B0BWND9WBR'));
  const country=realControls?new FixtureInput('','Deutschland'):new FixtureSelect('Land','DE',[['DE','Deutschland']]);
  const city=new FixtureInput(realControls?'':'Ort'),postal=new FixtureInput(realControls?'':'Postleitzahl');
  const dialogReturn=new FixtureInput('');
  const returnOption=new FixtureNode('LI');returnOption.textContent='Fixture returns (0 Angebote)';returnOption.hidden=true;
  dialogReturn.click=()=>{returnOption.hidden=false;};returnOption.click=()=>{returnOption.clicked++;dialogReturn.value='Fixture returns';returnOption.hidden=true;};
  if(location){const row=(label,control,...extra)=>new FixtureNode('DIV').append(heading(label),control,...extra);
    const dialog=new FixtureNode('DIV','', '',{role:'dialog'}).append(heading('Artikelstandort'),...(realControls?[heading('Ihre Einstellungen'),row('Land oder Region',country),row('PLZ',postal),row('Ort',city),row('Rücknahmebedingungen',dialogReturn,returnOption)]:[country,city,postal]));dialog.innerText='Ihre Einstellungen Artikelstandort Rücknahmebedingungen';body.append(dialog);}
  const contactName=new FixtureInput('Firmenname'),street=new FixtureInput('Straße und Hausnummer'),contactCity=new FixtureInput('Ort'),contactPost=new FixtureInput('Postleitzahl'),email=new FixtureInput('E-Mail');
  if(manufacturer){const dialog=new FixtureNode('FIELDSET').append(heading('Produkthersteller'),new FixtureSelect('Land','DE',[['DE','Deutschland']]),contactName,street,contactCity,contactPost,email);body.append(dialog);}
  const document={body,querySelectorAll:s=>body.querySelectorAll(s),getElementById:id=>id==='shipping-options'?shipList:null};
  const ctx={document,location:{href:url},URL,Date,HTMLInputElement:FixtureInput,HTMLTextAreaElement:FixtureInput,HTMLSelectElement:FixtureSelect,Event:class{constructor(type){this.type=type;}},getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'}),setTimeout:resolve=>resolve()};
  vm.runInNewContext(source.slice(fillStart,fillEnd)+'\nthis.fill=completeOpenDraft;',ctx);
  const completion={sku:'AMZ-B095T4X6Z3',categoryId:'1234',categoryName:'Trinkwassersprudler',itemSpecifics:{Modell:['SodaStream DUO'],Marke:['Different brand'],Preis:['0.01']},policies:{fulfillment:{name:'Fixture shipping'},return:{name:'Fixture returns'},payment:{name:'Fixture payment'}},location:{city:'Fixture City',postalCode:'12345',country:'DE'},manufacturer:manufacturer?{companyName:'Fixture Manufacturer',addressLine1:'Fixture 1',city:'Fixture City',postalCode:'12345',country:'DE',email:'fixture@example.invalid'}:null};
  const run=options=>ctx.fill({mode:'fill',draftId:'5271096420302',completion,...options});
  return {ctx,run,completion,ship,shipOption,returns,payment,model,modelOption,brand,unrelatedModel,city,postal,dialogReturn,returnOption,save,publish,contactName,street,email};
}
test('exact open draft: existing options and scoped empty model are filled, existing values and unrelated fields stay unchanged',async()=>{
  const d=draftDom();
  const probe=await d.ctx.fill({mode:'probe'});
  assert.equal(probe.sku,d.completion.sku);
  const result=await d.run();
  assert.equal(result.ok,true);
  assert.equal(d.ship.value,'s1');
  assert.equal(d.returns.value,'r1');
  assert.equal(d.payment.value,'p1');
  assert.equal(d.model.value,'SodaStream DUO');
  assert.equal(d.brand.value,'SodaStream');
  assert.equal(d.unrelatedModel.value,'');
  assert.equal(d.save.clicked+d.publish.clicked,0);
  assert.equal(result.savedOrPublished,false);
  const repeat=await d.run();
  assert.equal(repeat.filled.length,0);
});
test('wrong SKU, changed draft, active listing or ambiguous identity fail before any change',async()=>{
  for(const options of [{sku:'AMZ-B0BWND9WBR'},{duplicateSku:true},{url:'https://www.ebay.de/lstng?itemId=5271096420302&mode=ReviseItem'}]){
    const d=draftDom(options);
    assert.equal((await d.run()).ok,false);
    assert.equal(d.ship.value,'');assert.equal(d.model.value,'');
  }
  const d=draftDom();
  assert.equal((await d.run({draftId:'99999999999'})).ok,false);
  assert.equal(d.model.value,'');
});
test('wrong category, missing policy option and existing model never guessed or overwritten',async()=>{
  const d=draftDom({category:'9999',missingReturn:true,existingModel:'Existing model'});
  const result=await d.run();
  assert.equal(d.model.value,'Existing model');
  assert.equal(d.returns.value,'');
  assert.ok(result.skipped.some(s=>s.includes('Kategorie')));
  assert.equal(d.save.clicked+d.publish.clicked,0);
});
test('dispatch location only filled after explicit confirmation in exact location dialog',async()=>{
  const d=draftDom({location:true});
  await d.run({locationConfirmed:false});
  assert.equal(d.city.value,'');assert.equal(d.postal.value,'');
  await d.run({locationConfirmed:true});
  assert.equal(d.city.value,'Fixture City');assert.equal(d.postal.value,'12345');
  assert.equal(d.save.clicked+d.publish.clicked,0);
});
test('complete GPSR evidence only populates the opened matching contact form',async()=>{
  const d=draftDom({manufacturer:true});
  await d.run();
  assert.equal(d.contactName.value,'Fixture Manufacturer');
  assert.equal(d.street.value,'Fixture 1');
  assert.equal(d.email.value,'fixture@example.invalid');
  assert.equal(d.save.clicked+d.publish.clicked,0);
});
test('completion lookup rejects ambiguous records, stale snapshots and foreign SKU',()=>{
  const task={sku:'AMZ-B095T4X6Z3',taskId:'fixture',completion:{sku:'AMZ-B095T4X6Z3',capturedAt:Date.now()}};
  let tasks={a:task};
  const ctx={Date,readDraftTasks:()=>tasks};
  vm.runInNewContext(source.slice(fillEnd,source.indexOf('  async function completeDraftFromButton(',fillEnd))+'\nthis.lookup=completionTaskForSku;',ctx);
  assert.equal(ctx.lookup(task.sku).taskId,'fixture');
  assert.equal(ctx.lookup('AMZ-B0BWND9WBR'),null);
  tasks={a:task,b:{...task,taskId:'other'}};
  assert.equal(ctx.lookup(task.sku),null);
  tasks={a:{...task,completion:{...task.completion,capturedAt:Date.now()-8*24*60*60*1000}}};
  assert.equal(ctx.lookup(task.sku),null);
});
test('completion button uses activeTab only; no new permissions, no creation or publishing action',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url),'utf8'));
  const html=await readFile(new URL('../popup.html',import.meta.url),'utf8');
  assert.deepEqual(manifest.permissions,['activeTab','cookies','scripting','tabs']);
  assert.ok(!manifest.host_permissions.some(s=>s.includes('ebay.')));
  assert.match(html,/id="completeOpenEbayDraft"/);
  assert.match(source.slice(fillEnd,buttonEnd),/chrome\.scripting\.executeScript/);
  assert.doesNotMatch(source.slice(fillStart,buttonEnd),/requestSellerAction|create-draft|publishOffer|form\.submit|requestSubmit|fetch\(/);
});


test('unlabelled shipping input with exact adjacent heading uses existing custom option and confirms the displayed value',async()=>{
  const d=draftDom({customShipping:true});
  const result=await d.run();
  assert.equal(d.ship.value,'Fixture shipping');
  assert.equal(d.shipOption.clicked,1);
  assert.ok(result.filled.includes('Versandbedingungen'));
  const repeat=await d.run();
  assert.equal(repeat.filled.length,0);
  assert.equal(d.shipOption.clicked,1);
});
test('existing selected custom option is not replaced when its search input is blank',async()=>{
  const d=draftDom({customShipping:true,selectedShipping:true});
  const result=await d.run();
  assert.equal(d.shipOption.clicked,0);
  assert.ok(result.existing.includes('Versandbedingungen'));
});


test('actual German eBay draft shape: unlabelled SKU input next to exact field help control, plus SKU visibility checkbox',async()=>{
  const d=draftDom({skuHelp:true,sku:'AMZ-B0DZ745RCW',url:'https://www.ebay.de/lstng?draftId=5269659234100&mode=AddItem'});
  const probe=await d.ctx.fill({mode:'probe'});
  assert.equal(probe.ok,true);
  assert.equal(probe.sku,'AMZ-B0DZ745RCW');
  assert.equal(probe.draftId,'5269659234100');
});
test('unlabelled AMZ-like value without field evidence, ambiguous SKU scope and conflicting labelled SKU remain blocked',async()=>{
  for(const options of [{unlabelledSku:true},{skuHelp:true,ambiguousSkuScope:true},{skuHelp:true,duplicateSku:true}]){
    const d=draftDom(options);
    assert.equal((await d.ctx.fill({mode:'probe'})).ok,false);
    assert.equal(d.ship.value,'');
  }
});


test('observed eBay settings dialog: unlabeled Land oder Region, PLZ, Ort and scoped return choice',async()=>{
  const d=draftDom({location:true,realControls:true});
  const result=await d.run({locationConfirmed:true});
  assert.equal(d.city.value,'Fixture City');
  assert.equal(d.postal.value,'12345');
  assert.equal(d.dialogReturn.value,'Fixture returns');
  assert.equal(d.returnOption.clicked,1);
  assert.equal(d.ship.value,'');
  assert.equal(d.model.clicked,0);
  assert.equal(d.save.clicked+d.publish.clicked,0);
  assert.ok(result.skipped.some(s=>s.includes('Fertig')));
});
test('observed categoryId and attributes.Model button: match exact category and scoped selectable aspect',async()=>{
  const d=draftDom({realControls:true});
  await d.run();
  assert.equal(d.model.textContent,'SodaStream DUO');
  assert.equal(d.modelOption.clicked,1);
  await d.run();
  assert.equal(d.modelOption.clicked,1);
  assert.equal(d.save.clicked+d.publish.clicked,0);
});
