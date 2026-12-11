import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../workflow-fix.js', import.meta.url), 'utf8');
const start = source.indexOf('function parseAmazonPriceText');
const end = source.indexOf('\n\n  function suggestedSellPrice', start);
if (start < 0 || end < 0) throw new Error('parseAmazonPriceText helper not found');
const helper = source.slice(start, end).replace(/^  /gm, '');

const context = {};
vm.createContext(context);
vm.runInContext(`${helper}\nthis.parseAmazonPriceText = parseAmazonPriceText;`, context);
const parse = context.parseAmazonPriceText;

assert.equal(parse('9,99 €'), 9.99);
assert.equal(parse('19.99 EUR'), 19.99);
assert.equal(parse('1.299,99 €'), 1299.99);
assert.equal(parse('$1,299.99'), 1299.99);
assert.equal(parse('1.299 €'), 1299);
assert.equal(parse(''), 0);

console.log('✅ Amazon price parsing regression cases passed');


// The real workflow merger must fill the required type when the original
// Amazon title proves it and the eBay taxonomy offers a matching value.
const normalizeStart=source.indexOf('  function normalizeText(');
const normalizeEnd=source.indexOf('  function parseAmazonPriceText(',normalizeStart);
const detailStart=source.indexOf('  function normalizeSpecificKey(');
const detailEnd=source.indexOf('\n  getCurrentProduct =',detailStart);
const mergeStart=source.indexOf('  mergeDesignerFactsIntoSpecifics = function');
const mergeEnd=source.indexOf('\n  validateDraftInput =',mergeStart);
assert.ok(normalizeStart>=0 && normalizeEnd>normalizeStart && detailStart>=0 && detailEnd>detailStart && mergeStart>=0 && mergeEnd>mergeStart);
function mergeType(title,allowed,existing={},details={},name='Produktart') {
  const box={value:'',dispatchEvent(){}};
  const ctx={
    state:{product:{title,details},designerFacts:{productType:'',category:''}},
    clean:v=>String(v??'').trim(),
    originalMergeDesignerFactsIntoSpecifics:()=>({...existing}),
    $:()=>box,Event:class {},mergeDesignerFactsIntoSpecifics:null
  };
  vm.runInNewContext(source.slice(normalizeStart,normalizeEnd)+source.slice(detailStart,detailEnd)+source.slice(mergeStart,mergeEnd),ctx);
  return JSON.parse(JSON.stringify(ctx.mergeDesignerFactsIntoSpecifics({required:[name],aspects:[{name,mode:'SELECTION_ONLY',values:allowed}]})));
}
assert.deepEqual(mergeType('Apple 20W USB-C Power Adapter',['Kabel','Netzteil','Powerbank']),{Produktart:['Netzteil']});
assert.deepEqual(mergeType('Apple 20W USB-C Power Adapter',['Kabel','Powerbank']),{});
assert.deepEqual(mergeType('USB-C Kabel für Apple 20W USB-C Power Adapter',['Netzteil']),{});
assert.deepEqual(mergeType('Apple 20W USB-C Power Adapter',['Netzteil'],{Produktart:['Ladegerät']}),{Produktart:['Ladegerät']});
assert.deepEqual(mergeType('Apple 20W USB-C Power Adapter',['Netzteil'],{}, {},'Anschlusstyp'),{});
console.log('Amazon adapter product-type regression passed');
