const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const AxeBuilder = require(path.join(__dirname, '../tools/browser/node_modules/@axe-core/playwright')).default;
const base = process.env.LEDGER_TEST_URL;
assert.match(base || '', /^http:\/\/127\.0\.0\.1:[0-9]+$/, 'Only a disposable loopback server is allowed');
const output = process.env.LEDGER_SCREENSHOT_DIR || '/tmp';
(async () => {
 const browser = await chromium.launch({headless:true, executablePath:process.env.LEDGER_CHROMIUM || undefined,args:['--no-sandbox']});
 const context = await browser.newContext({viewport:{width:1440,height:1000},colorScheme:'light'});
 const page = await context.newPage();
 const errors=[];
 const accessibilityResults=[];
 const checkAccessibility=async(name)=>{
  const result=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
  const violations=result.violations.map(item=>({id:item.id,impact:item.impact,help:item.helpUrl,targets:item.nodes.map(node=>node.target),details:item.nodes.map(node=>node.failureSummary)}));
  accessibilityResults.push({name,violations});
  fs.writeFileSync(path.join(output,'accessibility.json'),JSON.stringify(accessibilityResults,null,2));
  assert.deepEqual(violations,[],`Accessibility violations on ${name}`);
 };
 page.on('pageerror',e=>errors.push(e.message));
 page.on('console',msg=>{if(msg.type()==='error') errors.push(msg.text());});
 await page.goto(base + '/about');
 assert.match(await page.title(),/Ledger of Ages/);
 assert.equal(await page.locator('h1').count(),1);
 assert.match(await page.locator('link[rel=canonical]').getAttribute('href'),/\/about$/);
 await checkAccessibility('public-desktop');
 await page.screenshot({path:path.join(output,'public-about-desktop.png'),fullPage:true});
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`public overflow ${width}`);
  if(width===390) {
   await checkAccessibility('public-mobile');
   await page.screenshot({path:path.join(output,'public-about-mobile.png'),fullPage:true});
  }
 }
 await page.getByText('Pot să îmi creez un cont aici?',{exact:true}).click();
 assert.equal(await page.locator('details[open]').count(),1);
 await page.goto(base + '/guide');
 assert.equal(await page.locator('h1').count(),1);
 assert.match(await page.title(),/Ghid:/);
 await checkAccessibility('guide-desktop');
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`guide overflow ${width}`);
  if(width===390){await checkAccessibility('guide-mobile');await page.screenshot({path:path.join(output,'ledger-guide-mobile.png'),fullPage:true});}
 }
 await page.goto(base + '/');
 await checkAccessibility('login');
 const themeContrast=await page.getByRole('button',{name:'Intra in cont'}).evaluate(async button=>{
  const luminance=color=>color.match(/[\d.]+/g).slice(0,3).map(Number).map(value=>{
   const channel=value/255;
   return channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4;
  }).reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
  const samples=[];
  for(let change=0;change<2;change++) {
   document.querySelector('[data-theme-toggle]').click();
   const start=performance.now();
   do {
    const style=getComputedStyle(button);
    const foreground=luminance(style.color),background=luminance(style.backgroundColor);
    samples.push({theme:document.documentElement.dataset.theme,foreground:style.color,background:style.backgroundColor,
     ratio:(Math.max(foreground,background)+.05)/(Math.min(foreground,background)+.05)});
    await new Promise(requestAnimationFrame);
   } while(performance.now()-start<200);
  }
  return samples;
 });
 assert.deepEqual([...new Set(themeContrast.map(sample=>sample.theme))],['dark','light']);
 assert.deepEqual(themeContrast.filter(sample=>sample.ratio<4.5),[],'Button contrast during theme changes');
 await page.screenshot({path:path.join(output, 'ledger-login-desktop.png'),fullPage:true});
 await page.getByLabel('Utilizator',{exact:true}).fill('tester');
 await page.getByLabel('Parola',{exact:true}).fill('test-only-password');
 await Promise.all([page.waitForNavigation(), page.getByRole('button',{name:'Intra in cont'}).click()]);
 assert.equal(await page.locator('h1').innerText(),'Mai multa claritate.\nMai mult control.');
 const token = await page.locator('[name=csrf_token]').first().getAttribute('value');
 for(const [date,cat,desc,amount] of [['2026-10-01','Venituri','Salariu octombrie','6400'],['2026-10-03','Locuinta','Chirie','-1800'],['2026-10-05','Mancare','Cumparaturi saptamanale','-236.50'],['2026-10-12','Hobby','Carti & muzica','-125'],['2026-10-15','Utilitati','Internet & electricitate','-189.90'],['2026-11-01','Venituri','Proiect freelance','1200']]){
   const response=await page.request.post(base + '/',{form:{cmd:'add',date,cat,desc,amount,csrf_token:token}});
   assert.equal(response.status(),200);
 }
 await page.reload();
 assert.equal(await page.locator('[data-transaction]').count(),6);
 assert.match(await page.locator('.metric-balance strong').innerText(),/5,248.60/);
 await checkAccessibility('ledger');
 await page.screenshot({path:path.join(output, 'ledger-desktop.png'),fullPage:true});
 for(const width of [320,375,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  const dimensions=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
  assert.ok(dimensions.scroll<=dimensions.client,`overflow ${width}: ${JSON.stringify(dimensions)}`);
  if(width===390) await page.screenshot({path:path.join(output, 'ledger-mobile.png'),fullPage:true});
 }
 await page.getByRole('link',{name:'Editeaza tranzactia 000003',exact:true}).click();
 assert.equal(await page.locator('#entry-amount').inputValue(),'-236.50');
 await page.locator('#entry-amount').fill('-200.25');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Actualizeaza',exact:true}).click()]);
 assert.match(await page.locator('[role=status]').innerText(),/actualizata/);
 const firstDelete=page.locator('[data-delete]').first();
 await firstDelete.getByRole('button').click();
 assert.equal(await page.locator('#delete-dialog').isVisible(),true);
 await page.getByRole('button',{name:'Anuleaza',exact:true}).click();
 assert.equal(await page.locator('[data-transaction]').count(),6);
 await page.locator('[data-theme-toggle]').click();
 await page.reload();
 assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
 await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:path.join(output, 'ledger-mobile-dark.png'),fullPage:true});
 await page.goto(base + '/?view=REPORT&kind=EXPENSE&from=2026-10-01&to=2026-10-31');
 assert.equal(await page.locator('.report tbody tr').count(),1);
 assert.match(await page.locator('.report tbody').innerText(),/-2,315.15/);
 await page.screenshot({path:path.join(output, 'ledger-report-mobile.png'),fullPage:true});
 const dimensions=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
 assert.ok(dimensions.scroll<=dimensions.client,'report overflow');
 await page.locator('[data-range=previous]').click();
 const previous = new Date(); previous.setDate(1); previous.setMonth(previous.getMonth()-1);
 assert.equal(new URL(page.url()).searchParams.get('from'), `${previous.getFullYear()}-${String(previous.getMonth()+1).padStart(2,'0')}-01`);
 await page.goto(base + '/?view=BUDGET&month=2026-10');
 await checkAccessibility('budgets');
 await page.locator('#budget-Mancare').fill('300');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Salveaza buget Mancare',exact:true}).click()]);
 assert.match(await page.locator('[data-budget=Mancare] .budget-actual').innerText(),/200.25/);
 assert.equal(await page.locator('[data-budget=Mancare] progress').getAttribute('value'),'67');
 await page.locator('#budget-Hobby').fill('100');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Salveaza buget Hobby',exact:true}).click()]);
 assert.match(await page.locator('[data-budget=Hobby]').innerText(),/Limita depasita/);
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`budget overflow at ${width}`);
  if(width===390) await page.screenshot({path:path.join(output,'ledger-budgets-mobile.png'),fullPage:true});
  if(width===1440) await page.screenshot({path:path.join(output,'ledger-budgets-desktop.png'),fullPage:true});
 }
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Luna urmatoare',exact:true}).click()]);
 assert.equal(new URL(page.url()).searchParams.get('month'),'2026-11');
 assert.equal(await page.locator('#budget-Mancare').inputValue(),'');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Luna precedenta',exact:true}).click()]);
 assert.equal(await page.locator('#budget-Mancare').inputValue(),'300.00');
 await page.getByRole('button',{name:'Elimina buget Hobby',exact:true}).click();
 assert.equal(await page.locator('#delete-title').innerText(),'Elimini limita de buget?');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Elimina limita',exact:true}).click()]);
 assert.equal(await page.getByRole('button',{name:'Elimina buget Hobby',exact:true}).count(),0);
 await page.goto(base + '/?view=RECURRING');
 await checkAccessibility('recurring');
 await page.locator('#rule-date').fill('2026-10-31');
 await page.locator('#rule-cat').selectOption('Hobby');
 await page.locator('#rule-desc').fill('Cafea recurenta');
 await page.locator('#rule-amount').fill('-45');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Salveaza regula',exact:true}).click()]);
 assert.equal(await page.locator('[data-rule]').count(),1);
 assert.ok(!(await (await page.request.get(base+'/?export=csv')).text()).includes('Cafea recurenta'));
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Inregistreaza scadenta',exact:true}).click()]);
 assert.match(await page.locator('[data-rule]').innerText(),/2026-11-30/);
 let csvText=await (await page.request.get(base+'/?export=csv')).text();
 assert.equal(csvText.split('Cafea recurenta').length-1,1);
 const generatedId=csvText.split('\n').find(line=>line.includes('Cafea recurenta')).split(',')[0];
 let currentToken=await page.locator('[name=csrf_token]').first().getAttribute('value');
 await page.request.post(base+'/',{form:{cmd:'rule-book',id:'000001',due:'2026-10-31',csrf_token:currentToken}});
 assert.equal((await (await page.request.get(base+'/?export=csv')).text()).split('Cafea recurenta').length-1,1);
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Pune in pauza',exact:true}).click()]);
 assert.match(await page.locator('[data-rule]').innerText(),/In pauza/);
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Reia regula',exact:true}).click()]);
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`recurring overflow ${width}`);
  if(width===390) await page.screenshot({path:path.join(output,'ledger-recurring-mobile.png'),fullPage:true});
 }
 await page.getByRole('link',{name:'Editeaza',exact:true}).click();
 assert.equal(await page.locator('#rule-amount').inputValue(),'-45.00');
 await page.locator('#rule-amount').fill('-50');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Salveaza regula',exact:true}).click()]);
 currentToken=await page.locator('[name=csrf_token]').first().getAttribute('value');
 await page.request.post(base+'/',{form:{cmd:'del',id:generatedId,csrf_token:currentToken}});
 await page.request.post(base+'/',{form:{cmd:'rule-book',id:'000001',due:'2026-10-31',csrf_token:currentToken}});
 assert.ok(!(await (await page.request.get(base+'/?export=csv')).text()).includes('Cafea recurenta'));
 await page.getByRole('button',{name:'Arhiveaza',exact:true}).click();
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Arhiveaza regula',exact:true}).click()]);
 assert.equal(await page.locator('[data-rule]').count(),0);
 await page.goto(base + '/?view=AUDIT');
 assert.match(await page.locator('main').innerText(),/UPDATE/);
 await page.goto(base + '/');
 await page.keyboard.press('/');
 assert.equal(await page.locator('#search').evaluate(e=>e===document.activeElement),true);
 await page.locator('#search').blur();
 await page.keyboard.press('?');
 assert.equal(await page.locator('#help-dialog').isVisible(),true);
 await page.keyboard.press('Escape');
 await firstDelete.getByRole('button').click();
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Sterge tranzactia',exact:true}).click()]);
 assert.equal(await page.locator('[data-transaction]').count(),5);
 await page.getByRole('link',{name:'Import CSV',exact:true}).click();
 await checkAccessibility('import-upload');
 await page.locator('#csv-file').setInputFiles({name:'browser-import.csv',mimeType:'text/csv',buffer:Buffer.from('data,categorie,descriere,suma\n2026-02-01,Venituri,CSV salariu,100.01\n2026-02-02,Mancare,CSV cumparaturi,-10.02\n2026-02-02,Mancare,CSV cumparaturi,-10.02\n')});
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Continua la coloane'}).click()]);
 assert.equal(await page.locator('#map-day').inputValue(),'0');
 await checkAccessibility('import-mapping');
 for(const width of [320,375,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`import mapping overflow ${width}`);
 }
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Verifica tranzactiile'}).click()]);
 assert.match(await page.locator('main').innerText(),/Duplicat · omis/);
 await checkAccessibility('import-preview');
 for(const width of [320,375,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`import preview overflow ${width}`);
  if([390,1440].includes(width)) await page.screenshot({path:path.join(output,`ledger-import-${width}.png`),fullPage:true});
 }
 const confirmation=await page.locator('form[action$="/confirm"]').getAttribute('action');
 await page.locator('[data-theme-toggle]').click();
 await checkAccessibility('import-preview-light');
 await page.setViewportSize({width:390,height:900});
 await page.screenshot({path:path.join(output,'ledger-import-light-mobile.png'),fullPage:true});
 const importCsrf=await page.locator('form[action$="/confirm"] [name=csrf_token]').inputValue();
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Confirma importul (2)',exact:true}).click()]);
 await page.getByRole('heading',{name:'Import incheiat.',exact:true}).waitFor();
 await checkAccessibility('import-result');
 await page.request.post(base+confirmation,{form:{csrf_token:importCsrf}});
 const exportedImport=await (await page.request.get(base+'/?export=csv')).text();
 assert.equal((exportedImport.match(/CSV salariu/g)||[]).length,1);
 assert.equal((exportedImport.match(/CSV cumparaturi/g)||[]).length,1);
 await page.getByRole('link',{name:'Conturi',exact:true}).click();
 await checkAccessibility('accounts-empty');
 await page.locator('#account-name').fill('Card browser');
 await page.locator('#account-kind').selectOption('card');
 await page.locator('#account-opening').fill('200');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Creeaza contul',exact:true}).click()]);
 assert.equal(await page.locator('[data-account]').count(),2);
 await page.locator('#account-name').fill('Cont economii browser');
 await page.locator('#account-kind').selectOption('bank');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Creeaza contul',exact:true}).click()]);
 await page.locator('#transfer-source').selectOption('2');
 await page.locator('#transfer-destination').selectOption('3');
 await page.locator('#transfer-amount').fill('25.10');
 await page.locator('#transfer-description').fill('Transfer browser');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Inregistreaza transferul',exact:true}).click()]);
 assert.equal(await page.locator('[data-transfer]').count(),1);
 assert.match(await page.locator('[data-account="2"]').innerText(),/174.90/);
 await checkAccessibility('accounts-transfer');
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`accounts overflow ${width}`);
  if(width===390) await page.screenshot({path:path.join(output,'ledger-accounts-mobile.png'),fullPage:true});
 }
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Anuleaza transferul #1',exact:true}).click()]);
 assert.match(await page.locator('[data-account="2"]').innerText(),/200.00/);
 await page.locator('[data-account="2"]').getByRole('link',{name:'Tranzactii',exact:true}).click();
 assert.equal(await page.locator('#filter-account').inputValue(),'2');
 assert.equal(await page.locator('#entry-account').inputValue(),'2');
 await page.getByRole('link',{name:'Obiective',exact:true}).click();
 await checkAccessibility('goals-empty');
 await page.locator('#goal-name').fill('Vacanta browser');
 await page.locator('#goal-account').selectOption('2');
 await page.locator('#goal-target').fill('100');
 await page.locator('#goal-deadline').fill('2027-12-31');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Creeaza obiectivul',exact:true}).click()]);
 let goal=page.locator('[data-goal="1"]');
 await goal.locator('[name=amount]').fill('40.25');
 await goal.locator('[name=note]').fill('Contributie browser');
 await Promise.all([page.waitForNavigation(),goal.getByRole('button',{name:'Salveaza alocarea pentru Vacanta browser',exact:true}).click()]);
 assert.match(await page.locator('[data-goal="1"]').innerText(),/40.25/);
 await checkAccessibility('goals-funded');
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`goals overflow ${width}`);
  if([390,1440].includes(width)) await page.screenshot({path:path.join(output,`ledger-goals-${width}.png`),fullPage:true});
 }
 goal=page.locator('[data-goal="1"]');
 await goal.locator('[name=amount]').fill('59.75');
 await Promise.all([page.waitForNavigation(),goal.getByRole('button',{name:'Salveaza alocarea pentru Vacanta browser',exact:true}).click()]);
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Finalizeaza Vacanta browser',exact:true}).click()]);
 assert.match(await page.locator('[data-goal="1"]').innerText(),/Finalizat/);
 await checkAccessibility('goals-completed');
 await page.getByRole('link',{name:'Conturi',exact:true}).click();
 await page.locator('[data-account="2"]').getByRole('link',{name:'Verifica soldul',exact:true}).click();
 await checkAccessibility('reconciliation-form');
 await page.locator('#statement-balance').fill('180');
 await page.locator('#statement-note').fill('Extras demonstrativ browser');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Compara soldurile',exact:true}).click()]);
 assert.match(await page.locator('main').innerText(),/-20.00/);
 await checkAccessibility('reconciliation-preview');
 for(const width of [320,390,768,1440]) {
  await page.setViewportSize({width,height:900});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`reconciliation overflow ${width}`);
  if([390,1440].includes(width)) await page.screenshot({path:path.join(output,`ledger-reconciliation-${width}.png`),fullPage:true});
 }
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Confirma ajustarea (-20.00)',exact:true}).click()]);
 assert.match(await page.locator('main').innerText(),/Ajustare aplicata o singura data/);
 assert.equal(await page.locator('[data-reconciliation]').count(),1);
 await checkAccessibility('reconciliation-history');
 await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'Anuleaza ajustarea #1',exact:true}).click()]);
 assert.match(await page.locator('main').innerText(),/Inregistrare anulata/);
 await page.getByRole('link',{name:'Inapoi la conturi',exact:true}).click();
 assert.match(await page.locator('[data-account="2"]').innerText(),/200.00/);
 await page.getByRole('button',{name:'Iesi din cont'}).click();
 await page.getByRole('heading',{name:'Login',exact:true}).waitFor();
 await page.screenshot({path:path.join(output, 'ledger-login-mobile.png'),fullPage:true});
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({result:'passed',viewports:[320,375,390,768,1440],checks:'login, CRUD, CSRF, PRG, totals, reports, budgets, recurring, CSV mapping/preview/import/replay, accounts, transfers/void, goals/funding/completion, reconciliation/adjustment/void, duplicate protection, filters, theme, dialogs, shortcuts, logout, no overflow, no browser errors'}));
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
