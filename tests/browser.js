"use strict";
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright-core');
const root = path.resolve(__dirname, '..');
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.woff2':'font/woff2'};
const server = http.createServer((req,res)=>{
 const requested=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
 const file=path.resolve(root,'.'+(requested==='/'?'/index.html':requested));
 if(!file.startsWith(root+path.sep)){res.writeHead(403);return res.end();}
 fs.readFile(file,(error,data)=>{res.writeHead(error?404:200,{'content-type':types[path.extname(file)]||'application/octet-stream'});res.end(error?'Not found':data);});
});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
 try {
  const page=await browser.newPage();const errors=[],missing=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.url().startsWith(base)&&r.status()>=400)missing.push(r.url());});
  // Exercise local workflows only. Never send test authentication or data to
  // the embedded real Firebase project; configuration is disabled in memory.
  await page.route(/\/js\/cloud-config\.js(?:\?.*)?$/,route=>route.fulfill({contentType:'text/javascript',body:'window.PMS.cloudConfig = {};'}));
  await page.goto(base);await page.waitForFunction(()=>window.PMS&&PMS.store.initialized);
  await page.evaluate(()=>{
    const res=PMS.auth.createUser({username:'browser-admin',password:'test-password',name:'Browser Admin'});
    if(res.error)throw new Error(res.error);
    const login=PMS.auth.login('browser-admin','test-password');if(login.error)throw new Error(login.error);
    const users=PMS.utils.deepClone(PMS.store.data.users),data=PMS.seed.build();data.users=users;
    PMS.store.setData(data);PMS.authUI.hide();PMS.app.init();
  });
  await page.evaluate(() => { PMS.router.navigate('/'); PMS.router.handle(); });
  assert.equal(await page.locator('.task-scope-link').count(), 3);
  await page.locator('.task-scope-link[href="#/tasks?scope=overdue"]').click();
  await page.waitForFunction(() => PMS.router.params.scope === 'overdue');
  await page.locator('.toolbar a[href="#/tasks"]').click();
  await page.waitForFunction(() => PMS.router.current === '/tasks');
  const sidebarToggle = page.locator('#sidebar-toggle');
  const sidebar = page.locator('#sidebar');
  const menuLabel = sidebarToggle.locator('.sidebar-toggle-label');
  assert.equal(await menuLabel.textContent(), await page.evaluate(() => PMS.i18n.t('nav.hideMenu')));
  await sidebarToggle.click();
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await menuLabel.textContent(), await page.evaluate(() => PMS.i18n.t('nav.showMenu')));
  await sidebarToggle.click();
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true');
  await page.locator('.sidebar-brand .brand-logo-img img:visible').click();
  await page.waitForFunction(() => PMS.router.current === '/');
  await page.evaluate(() => PMS.router.navigate('/tasks'));
  await page.waitForFunction(() => PMS.router.current === '/tasks');
  await page.locator('.sidebar-brand .brand-name').click();
  await page.waitForFunction(() => PMS.router.current === '/');
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.sidebar-close').click();
  assert.equal(await sidebar.isVisible(), false);
  await sidebarToggle.click();
  assert.equal(await sidebar.isVisible(), true);
  assert.equal(await sidebarToggle.getAttribute('aria-expanded'), 'true');
  await page.setViewportSize(desktopViewport);
  const longTaskIds = await page.evaluate(() => {
    const today = new Date(PMS.utils.todayISO() + 'T12:00:00');
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const title = 'VeryLongDashboardTaskTitle'.repeat(30);
    const ids = [yesterday, today].map(date => PMS.repos.tasks.add({
      title, dueDate: PMS.utils.toISODate(date), startDate: PMS.utils.toISODate(yesterday)
    }).id);
    ids.forEach(id => {
      const tasks = PMS.store.data.tasks;
      const index = tasks.findIndex(task => task.id === id);
      tasks.unshift(tasks.splice(index, 1)[0]);
    });
    PMS.router.handle();
    return ids;
  });
  assert.equal(await page.locator('.dash-lists .pp-name').filter({hasText:'VeryLongDashboardTaskTitle'}).count(),2);
  for (const width of [1280, 390]) {
    await page.setViewportSize({width,height:844});
    const layout = await page.locator('.dash-lists').evaluate(grid => ({
      columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length,
      fits: grid.scrollWidth <= grid.clientWidth,
      cardsFit: [...grid.children].every(card => card.scrollWidth <= card.clientWidth)
    }));
    assert.deepEqual(layout,{columns:width === 390 ? 1 : 2,fits:true,cardsFit:true});
  }
  await page.setViewportSize(desktopViewport);
  await page.evaluate(ids => ids.forEach(id => PMS.repos.tasks.remove(id)), longTaskIds);
  await page.evaluate(() => {
    const original = { user:PMS.auth.currentUser, configured:PMS.cloudsync.isConfigured,
      registered:PMS.cloudsync.inboxPushRegistered, enable:PMS.cloudsync.enableInboxPush,
      disable:PMS.cloudsync.disableInboxPush, request:Notification.requestPermission,
      permission:Object.getOwnPropertyDescriptor(Notification,'permission') };
    let permission='default', registered=false;
    PMS.auth.currentUser=()=>({...original.user(),cloudUid:'notification-test'});
    PMS.cloudsync.isConfigured=()=>true;
    PMS.cloudsync.inboxPushRegistered=()=>registered;
    PMS.cloudsync.enableInboxPush=async()=>{registered=true;};
    PMS.cloudsync.disableInboxPush=async()=>{registered=false;};
    Object.defineProperty(Notification,'permission',{configurable:true,get:()=>permission});
    Notification.requestPermission=async()=>{permission='granted';return permission;};
    Object.defineProperty(navigator.serviceWorker,'getRegistration',{configurable:true,
      value:async()=>({pushManager:{getSubscription:async()=>registered ? {} : null}})});
    window.restoreNotificationTest=()=>{
      PMS.auth.currentUser=original.user;PMS.cloudsync.isConfigured=original.configured;
      PMS.cloudsync.inboxPushRegistered=original.registered;PMS.cloudsync.enableInboxPush=original.enable;
      PMS.cloudsync.disableInboxPush=original.disable;Notification.requestPermission=original.request;
      Object.defineProperty(Notification,'permission',original.permission);
      delete navigator.serviceWorker.getRegistration;
      PMS.notifications.refreshPrompt();
    };
    PMS.notifications.refreshPrompt();
  });
  const notificationPrompt=page.locator('#notification-prompt');
  await notificationPrompt.waitFor({state:'visible'});
  await notificationPrompt.locator('.btn-primary').click();
  await notificationPrompt.waitFor({state:'hidden'});
  await page.evaluate(()=>{PMS.router.navigate('/settings');PMS.router.handle();});
  const preferences=page.locator('.notification-preferences');
  await preferences.locator('button').last().click();
  await page.waitForFunction(()=>document.querySelector('.notification-preferences [role=status]').textContent===PMS.i18n.t('notifications.permissionGrantedNeedsRegistration'));
  await preferences.locator('button').first().click();
  await page.waitForFunction(()=>document.querySelector('.notification-preferences [role=status]').textContent===PMS.i18n.t('notifications.deviceActive'));
  await page.evaluate(()=>window.restoreNotificationTest());
  let routes=0;
  for(const lang of ['en','ar']){
    await page.evaluate(lang=>{PMS.i18n.setLang(lang);PMS.repos.settings.update({lang});},lang);
    for(const route of ['/','/projects','/tasks','/tasks/kanban','/tasks/gantt','/tasks/calendar','/people','/meetings','/reports','/settings','/activity']){
      await page.evaluate(route=>PMS.router.navigate(route),route);
      await page.waitForFunction(()=>document.getElementById('view-root').children.length>0);
      assert.equal(await page.locator('#view-root .error-state').count(),0,route);
      routes++;
    }
  }
  for (const width of [1280, 390]) {
    await page.setViewportSize({width,height:844});
    await page.evaluate(() => { PMS.router.navigate('/reports'); PMS.router.handle(); });
    const header = page.locator('.weekly-summary-header');
    assert.equal(await page.locator('.weekly-summary-metric').count(),3);
    assert.equal(await header.evaluate(el => el.scrollWidth <= el.clientWidth),true);
    const metricColumns = await page.locator('.weekly-summary').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    assert.equal(metricColumns,width === 390 ? 1 : 3);
  }
  await page.setViewportSize({width:1280,height:720});
  await page.evaluate(()=>PMS.router.navigate('/settings'));
  const sections=await page.locator('.settings-nav button').allTextContents();assert.equal(sections.length,8);
  for(const text of sections){
    await page.locator('.settings-nav button').filter({hasText:text}).click();
    assert.ok(await page.locator('.settings-body').textContent());
  }
  // A cloud refresh must repaint the list once, not recursively refresh it.
  await page.evaluate(()=>{
    window.backupRefreshCalls=0;
    window.originalBackupRefresh=PMS.backup.refresh;
    window.originalCloudEnabled=PMS.cloudsync.isEnabled;
    PMS.backup.refresh=()=>{window.backupRefreshCalls++;return Promise.resolve();};
    PMS.cloudsync.isEnabled=()=>true;
  });
  await page.locator('.settings-nav button').nth(5).click();
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(()=>window.backupRefreshCalls),1);
  await page.evaluate(()=>{PMS.backup.refresh=window.originalBackupRefresh;PMS.cloudsync.isEnabled=window.originalCloudEnabled;});
  await page.evaluate(() => PMS.editors.openTaskEditor(null, {}));
  const startDate = page.locator('.modal [data-key="startDate"] input');
  await startDate.waitFor();
  assert.equal(await startDate.inputValue(), await page.evaluate(() => PMS.utils.todayISO()));
  assert.equal(await startDate.evaluate(input => input.required), true);
  await page.locator('.modal [data-key="title"] input').fill('Missing start date');
  await startDate.fill('');
  await page.locator('.modal-footer button').last().click();
  assert.equal(await page.locator('.modal').count(), 1);
  assert.equal(await page.evaluate(() => PMS.repos.tasks.all().some(task => task.title === 'Missing start date')), false);
  await page.keyboard.press('Escape');
  const task=await page.evaluate(()=>{
    const task=PMS.repos.tasks.add({title:'Browser test task',status:'todo',priority:'low'});
    PMS.repos.tasks.update(task.id,{title:'Edited browser task'});
    PMS.store.undo();if(PMS.repos.tasks.get(task.id).title!=='Browser test task')throw new Error('undo');
    PMS.store.redo();if(PMS.repos.tasks.get(task.id).title!=='Edited browser task')throw new Error('redo');
    const temporary=PMS.repos.tasks.add({title:'Delete me',status:'todo',priority:'low'});
    PMS.repos.tasks.remove(temporary.id);if(PMS.repos.tasks.get(temporary.id)!==null)throw new Error('delete');
    return task.id;
  });
  const dependencies=await page.evaluate(taskId=>{
    PMS.repos.tasks.update(taskId,{startDate:'2026-10-04',dueDate:'2026-10-06'});
    const pred=PMS.repos.tasks.add({title:'Browser predecessor',status:'todo',startDate:'2026-10-01',dueDate:'2026-10-03'});
    const cycle=PMS.repos.tasks.add({title:'Would create a cycle',status:'todo',dependencies:[taskId]});
    return {pred:pred.id,cycle:cycle.id};
  },task);
  for(const lang of ['en','ar']){
    await page.setViewportSize({width:lang==='ar'?390:1280,height:844});
    await page.evaluate(({lang,task})=>{PMS.i18n.setLang(lang);PMS.editors.openTaskEditor(PMS.repos.tasks.get(task),{});},{lang,task});
    const field=page.locator('.dep-input');
    if(await field.locator('.dep-row').count()===0)await field.locator(':scope > button').click();
    const row=field.locator('.dep-row').first();
    const who=row.locator('select').first();
    assert.equal(await who.locator('option').evaluateAll((options,id)=>options.some(o=>o.value===id),task),false);
    assert.equal(await who.locator('option').evaluateAll((options,id)=>options.find(o=>o.value===id).disabled,dependencies.cycle),true);
    await row.locator('input[type=search]').fill('Browser predecessor');
    await who.selectOption(dependencies.pred);
    await row.locator('select').nth(1).selectOption('FF');
    assert.ok(await row.locator('.dep-explanation').textContent());
    await field.locator(':scope > button').click();
    assert.equal(await field.locator('.dep-row').nth(1).locator('select').first().locator('option').evaluateAll((options,id)=>options.find(o=>o.value===id).disabled,dependencies.pred),true);
    await field.locator('.dep-row').nth(1).locator('button').click();
    assert.equal(await row.locator('input[type=number]').count(),0,'simple dependencies have no lag field');
    const bounds=await row.boundingBox(),modalBounds=await page.locator('.modal').boundingBox();
    assert.ok(bounds.x>=modalBounds.x&&bounds.x+bounds.width<=modalBounds.x+modalBounds.width+1,'dependency fields fit modal in '+lang);
    if(lang==='ar')await page.screenshot({path:'/tmp/zms-dependencies-ar-mobile.png'});
    await page.locator('.modal-footer button').last().click();
    assert.equal(await page.locator('.modal').count(),0);
    const stored=await page.evaluate(id=>PMS.repos.tasks.dependenciesOf(id),task);
    assert.deepEqual(stored,[{id:dependencies.pred,type:'FF',lag:0}]);
    await page.evaluate(()=>PMS.router.navigate('/tasks'));
    if (await page.locator('.task-card-title').count()) {
      assert.ok(await page.locator('.task-card-title').first().isVisible());
      await page.evaluate(() => document.getElementById('sidebar').classList.add('collapsed'));
      await page.locator('.task-layout-toggle').click();
    }
    assert.ok((await page.locator('.dep-task-name').allTextContents()).includes('Browser predecessor'));
    await page.evaluate(()=>PMS.router.navigate('/tasks/gantt'));
    assert.ok((await page.locator('.gantt-links path title').allTextContents()).some(text=>text.includes('Browser predecessor')));
  }
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{
    PMS.i18n.setLang('en');
    const today=PMS.utils.parseDate(PMS.utils.todayISO()),day=86400000;
    PMS.repos.tasks.add({title:'Browser date span',startDate:PMS.utils.toISODate(new Date(today.getTime()-60*day)),dueDate:PMS.utils.toISODate(new Date(today.getTime()+60*day))});
    PMS.router.navigate('/dashboard');PMS.router.handle();
    PMS.router.navigate('/tasks/gantt');PMS.router.handle();document.getElementById('sidebar').classList.add('collapsed');
  });
  const chart=page.locator('.gantt-root'),label=chart.locator('.gantt-row .gantt-label-col').first();
  const todayLine=await chart.locator('.gantt-today').first().boundingBox(),chartBounds=await chart.boundingBox();
  assert.ok(await chart.evaluate(el=>el.scrollLeft)>0,'Gantt initially scrolls past older months');
  assert.ok(todayLine.x>=chartBounds.x+260&&todayLine.x<chartBounds.x+chartBounds.width,'today is visible beside pinned labels on mobile');
  const beforeSticky=await label.boundingBox();await chart.evaluate(el=>{el.scrollLeft=100;});
  const afterSticky=await label.boundingBox();
  assert.ok(Math.abs(beforeSticky.x-afterSticky.x)<2,'task labels remain visible on horizontal scroll');
  const ganttFilters=page.locator('.gantt-filters');
  await ganttFilters.locator('input').first().fill('Browser predecessor');
  await ganttFilters.getByRole('button',{name:'Apply',exact:true}).click();
  assert.equal(await page.locator('.gantt-bar').count(),1);assert.equal(await page.locator('.gantt-links path').count(),0);
  await ganttFilters.getByRole('button',{name:'Clear',exact:true}).click();
  assert.ok(await page.locator('.gantt-bar').count()>1);
  await page.setViewportSize({width:1280,height:844});
  assert.ok(await page.locator('.gantt-label-title').evaluateAll(labels=>labels.every(label=>label.getBoundingClientRect().width>=79)),'critical/blocked badges must leave room for task names');
  await page.screenshot({path:'/tmp/zms-gantt-improved-desktop.png',fullPage:true});
  await page.evaluate(id=>PMS.editors.openTaskEditor(PMS.repos.tasks.get(id),{}),task);
  await page.waitForSelector('.modal');
  assert.ok(await page.locator('.modal').getAttribute('aria-labelledby'));
  await page.locator('.modal button').last().focus();await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(()=>document.activeElement===document.querySelector('.modal button')),true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(()=>document.activeElement===Array.from(document.querySelectorAll('.modal button,input,select,textarea,a[href],[tabindex]')).filter(el=>!el.disabled&&el.tabIndex>=0&&!el.hidden&&!el.closest('[hidden],[inert]')&&getComputedStyle(el).display!=='none').at(-1)),true);
  await page.keyboard.press('Escape');assert.equal(await page.locator('.modal').count(),0);
  await page.setViewportSize({width:390,height:844});
  for(const lang of ['en','ar']){
    await page.evaluate(lang=>{PMS.i18n.setLang(lang);document.getElementById('sidebar').classList.add('collapsed');},lang);
    await page.waitForFunction(lang=>{
      const rect=document.getElementById('sidebar').getBoundingClientRect();
      return lang==='ar' ? rect.x>=window.innerWidth-1 : rect.right<=1;
    },lang);
    const rect=await page.locator('#sidebar').boundingBox();
    assert.ok(lang==='ar'?rect.x>=389:rect.x+rect.width<=1,lang+' collapsed sidebar offscreen');
  }
  await page.evaluate(()=>PMS.store.flush());
  await page.reload();await page.waitForFunction(()=>window.PMS&&PMS.store.initialized);
  assert.equal(await page.evaluate(id=>PMS.repos.tasks.get(id).title,task),'Edited browser task');
  assert.equal(await page.evaluate(()=>PMS.auth.currentUser().username),'browser-admin');
  assert.deepEqual(errors,[]);assert.deepEqual(missing,[]);
  console.log('Browser checks passed: '+routes+' routes, 8 settings sections, task CRUD/undo/redo, typed dependency fields/guards/chips/Gantt in EN/AR, modal keyboard access, mobile EN/AR, IndexedDB reload and session persistence.');
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
