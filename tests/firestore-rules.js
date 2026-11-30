"use strict";
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, writeBatch, getDoc, deleteDoc, getDocs, query, collection, where, runTransaction, serverTimestamp } = require('firebase/firestore');
let env;
before(async()=>{
  env=await initializeTestEnvironment({projectId:'demo-zms',firestore:{host:'127.0.0.1',port:8085,rules:fs.readFileSync(path.join(__dirname,'../firestore.rules'),'utf8')}});
  await env.withSecurityRulesDisabled(async c=>{
    const db=c.firestore();
    for(const [uid,profile] of Object.entries({admin:{role:'admin',active:true,personId:'admin-person'},member:{role:'member',active:true,personId:'member-person'},manager:{role:'manager',active:true,personId:'manager-person'},disabled:{role:'member',active:false,personId:null}}))await setDoc(doc(db,'zms_auth_users',uid),profile);
    await setDoc(doc(db,'zms_auth/bootstrap'),{firstUid:'admin'});
    await setDoc(doc(db,'zms_projects/project'),{managerId:'manager-person'});
  });
});
after(async()=>{if(env)await env.cleanup();});
test('member may edit display name but not authorization fields',async()=>{
 const db=env.authenticatedContext('member').firestore(),ref=doc(db,'zms_auth_users/member');
 await assertSucceeds(updateDoc(ref,{displayName:'Member'}));
 for(const patch of [{personId:'manager-person'},{role:'admin'},{active:false},{email:'other@example.com'}])await assertFails(updateDoc(ref,patch));
 await assertFails(updateDoc(doc(db,'zms_projects/project'),{title:'Unauthorized'}));
});
test('disabled member cannot reactivate itself or edit its profile',async()=>{
 const ref=doc(env.authenticatedContext('disabled').firestore(),'zms_auth_users/disabled');
 await assertFails(updateDoc(ref,{active:true}));await assertFails(updateDoc(ref,{displayName:'Disabled'}));
});
test('admin may assign a person and reactivate an account',async()=>{
 const db=env.authenticatedContext('admin').firestore();
 await assertSucceeds(updateDoc(doc(db,'zms_auth_users/member'),{personId:'manager-person'}));
 await assertSucceeds(updateDoc(doc(db,'zms_auth_users/disabled'),{active:true}));
});
test('later signup cannot claim admin or attach an arbitrary person',async()=>{
 const db=env.authenticatedContext('new-member').firestore(),ref=doc(db,'zms_auth_users/new-member');
 await assertFails(setDoc(ref,{role:'admin',personId:null}));
 await assertFails(setDoc(ref,{role:'member',personId:'manager-person'}));
 await assertSucceeds(setDoc(ref,{role:'member',personId:null,active:true,displayName:'New',email:'new@example.com',createdAt:'2026-01-01'}));
});
test('creator cannot be rewritten to bypass delete permissions',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  for(const [col,rec] of Object.entries({zms_meetings:{attendees:[]},zms_tasks:{projectId:'project',assignees:[]},zms_projects:{managerId:'manager-person'}}))
   await setDoc(doc(c.firestore(),col,'other-created'),{...rec,createdByPersonId:'other-person'});
 });
 const db=env.authenticatedContext('manager').firestore();
 for(const col of ['zms_meetings','zms_tasks','zms_projects']){
  const ref=doc(db,col,'other-created');
  await assertFails(deleteDoc(ref));
  await assertFails(updateDoc(ref,{createdByPersonId:'manager-person'}));
  await assertFails(updateDoc(ref,{createdBy:'fake'}));
  await assertFails(updateDoc(ref,{createdByCloudUid:'manager'}));
  await assertSucceeds(updateDoc(ref,{title:'Allowed edit'}));
 }
 await assertFails(setDoc(doc(db,'zms_tasks/spoofed'),{projectId:'project',createdByPersonId:'other-person'}));
 await assertSucceeds(setDoc(doc(db,'zms_tasks/own'),{projectId:'project',createdByPersonId:'manager-person'}));
 await assertSucceeds(deleteDoc(doc(db,'zms_tasks/own')));
});
test('member reads only assigned/attended or own records and scoped queries work',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  for(const [col,field] of [['zms_tasks','assignees'],['zms_meetings','attendees']]){
   await setDoc(doc(c.firestore(),col,'private'),{[field]:['other-person'],createdByPersonId:'other-person'});
   await setDoc(doc(c.firestore(),col,'assigned'),{[field]:['manager-person'],createdByPersonId:'other-person'});
   await setDoc(doc(c.firestore(),col,'created'),{[field]:[],createdByPersonId:'manager-person'});
  }
 });
 // Prior admin test relinked this member to manager-person.
 const db=env.authenticatedContext('member').firestore();
 for(const [col,field]of [['zms_tasks','assignees'],['zms_meetings','attendees']]){
  await assertFails(getDoc(doc(db,col,'private')));
  await assertSucceeds(getDoc(doc(db,col,'assigned')));
  await assertSucceeds(getDoc(doc(db,col,'created')));
  await assertFails(getDocs(collection(db,col)));
  await assertSucceeds(getDocs(query(collection(db,col),where(field,'array-contains','manager-person'))));
  await assertSucceeds(getDocs(query(collection(db,col),where('createdByPersonId','==','manager-person'))));
 }
 await assertFails(getDocs(collection(db,'zms_activities')));
});
test('subtasks follow parent visibility and member status permissions',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  const db=c.firestore();
  await setDoc(doc(db,'zms_tasks/subtask-parent'),{id:'subtask-parent',projectId:'project',assignees:['manager-person'],createdByPersonId:'other-person'});
  await setDoc(doc(db,'zms_tasks/private-parent'),{id:'private-parent',projectId:'project',assignees:['other-person'],createdByPersonId:'other-person'});
  await setDoc(doc(db,'zms_subtasks/visible'),{id:'visible',taskId:'subtask-parent',title:'Subtask',status:'todo',createdByPersonId:'other-person'});
  await setDoc(doc(db,'zms_subtasks/private'),{id:'private',taskId:'private-parent',status:'todo'});
 });
 const db=env.authenticatedContext('member').firestore();
 await assertSucceeds(getDoc(doc(db,'zms_subtasks/visible')));
 await assertFails(getDoc(doc(db,'zms_subtasks/private')));
 await assertSucceeds(getDocs(query(collection(db,'zms_subtasks'),where('taskId','==','subtask-parent'))));
 const batchIds=['subtask-parent', ...Array.from({length:7},(_,i)=>'subtask-parent-extra-'+i)];
 await env.withSecurityRulesDisabled(async c=>{
  for (const id of batchIds.slice(1)) await setDoc(doc(c.firestore(),'zms_tasks',id),{assignees:['manager-person']});
 });
 await assertSucceeds(getDocs(query(collection(db,'zms_subtasks'),where('taskId','in',batchIds))));
 await assertFails(getDocs(query(collection(db,'zms_subtasks'),where('taskId','in',['subtask-parent','private-parent']))));
 await assertFails(getDocs(collection(db,'zms_subtasks')));
 await assertSucceeds(updateDoc(doc(db,'zms_subtasks/visible'),{status:'done',progress:100,updatedAt:'2026-01-01'}));
 await assertFails(updateDoc(doc(db,'zms_subtasks/visible'),{title:'Not allowed'}));
 await assertFails(updateDoc(doc(db,'zms_tasks/subtask-parent'),{title:'Not allowed'}));
 await assertFails(updateDoc(doc(db,'zms_projects/project'),{title:'Not allowed'}));
 await assertFails(updateDoc(doc(db,'zms_subtasks/visible'),{taskId:'private-parent'}));
 const manager=env.authenticatedContext('manager').firestore();
 await assertSucceeds(setDoc(doc(manager,'zms_subtasks/new'),{id:'new',taskId:'subtask-parent',createdByPersonId:'manager-person',status:'todo'}));
 await assertSucceeds(deleteDoc(doc(manager,'zms_subtasks/new')));
});
test('stable creator UID grants own-record access without letting a manager spoof attribution',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  const db=c.firestore();
  await setDoc(doc(db,'zms_auth_users/unlinked-manager'),{role:'manager',active:true,personId:null});
  await setDoc(doc(db,'zms_auth_users/unlinked-member'),{role:'member',active:true,personId:null});
  await setDoc(doc(db,'zms_tasks/uid-created'),{id:'uid-created',createdByCloudUid:'unlinked-member',assignees:[]});
 });
 const member=env.authenticatedContext('unlinked-member').firestore();
 await assertSucceeds(getDoc(doc(member,'zms_tasks/uid-created')));
 await assertSucceeds(getDocs(query(collection(member,'zms_tasks'),where('createdByCloudUid','==','unlinked-member'))));
 await assertFails(getDoc(doc(member,'zms_tasks/private')));
 const manager=env.authenticatedContext('unlinked-manager').firestore();
 await assertSucceeds(setDoc(doc(manager,'zms_tasks/uid-own'),{createdByCloudUid:'unlinked-manager',assignees:[]}));
 await assertSucceeds(deleteDoc(doc(manager,'zms_tasks/uid-own')));
 await assertFails(setDoc(doc(manager,'zms_tasks/uid-spoof'),{createdByCloudUid:'manager',assignees:[]}));
 await assertFails(setDoc(doc(manager,'zms_tasks/person-spoof'),{createdByCloudUid:'unlinked-manager',createdByPersonId:'other-person',assignees:[]}));
 await assertFails(updateDoc(doc(manager,'zms_projects/project'),{title:'Cannot manage without person link'}));
});
test('bootstrap is atomic and binds the first admin to its authenticated uid',async()=>{
 await env.clearFirestore();
 const db=env.authenticatedContext('first').firestore();
 await assertFails(setDoc(doc(db,'zms_auth_users/first'),{role:'admin',personId:null}));
 await assertFails(setDoc(doc(db,'zms_auth/bootstrap'),{firstUid:'other'}));
 const batch=writeBatch(db);batch.set(doc(db,'zms_auth_users/first'),{role:'admin',personId:null,active:true});batch.set(doc(db,'zms_auth/bootstrap'),{firstUid:'first'});
 await assertSucceeds(batch.commit());
 const other=env.authenticatedContext('second').firestore();
 await assertFails(setDoc(doc(other,'zms_auth_users/second'),{role:'admin',personId:null}));
 await assertFails(setDoc(doc(other,'zms_auth/bootstrap'),{firstUid:'second'}));
 await assertSucceeds(getDoc(doc(db,'zms_auth_users/first')));
});

test('admin reads activity from every active role while entries remain immutable and private to members',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  for(const role of ['member','manager','admin'])await setDoc(doc(c.firestore(),'zms_auth_users',role),{role,active:true,personId:role+'-person'});
 });
 for(const uid of ['member','manager','admin']){
  const db=env.authenticatedContext(uid).firestore();
  const event={id:'audit-'+uid,actor:uid,actorUid:uid,entity:'task',action:'status',at:'2026-01-01'};
  await assertSucceeds(setDoc(doc(db,'zms_activities',event.id),event));
  await assertFails(updateDoc(doc(db,'zms_activities',event.id),{actor:'Someone else'}));
 }
 const snapshot=await assertSucceeds(getDocs(collection(env.authenticatedContext('admin').firestore(),'zms_activities')));
 for(const uid of ['member','manager','admin'])if(!snapshot.docs.some(row=>row.data().actorUid===uid))throw new Error('Missing activity for '+uid);
 await assertFails(getDocs(collection(env.authenticatedContext('member').firestore(),'zms_activities')));
 await assertFails(setDoc(doc(env.unauthenticatedContext().firestore(),'zms_activities/anonymous'),{id:'anonymous'}));
 await env.withSecurityRulesDisabled(c=>setDoc(doc(c.firestore(),'zms_auth_users/inactive-auditor'),{role:'member',active:false}));
 await assertFails(setDoc(doc(env.authenticatedContext('inactive-auditor').firestore(),'zms_activities/inactive'),{id:'inactive'}));
});

test('manager may create tasks in another admins pillar assigned to the admin and the admin can read them',async()=>{
 await env.withSecurityRulesDisabled(async c=>{
  await setDoc(doc(c.firestore(),'zms_projects/foreign-pillar'),{id:'foreign-pillar',managerId:'admin-person'});
 });
 const manager=env.authenticatedContext('manager').firestore(),admin=env.authenticatedContext('admin').firestore();
 for(const id of ['manager-task-test','manager-test-4']){
  const row={id,title:id,projectId:'foreign-pillar',assignees:['admin-person'],createdByPersonId:'manager-person',createdByCloudUid:'manager',status:'todo'};
  await assertSucceeds(setDoc(doc(manager,'zms_tasks',id),row));
  await assertSucceeds(getDoc(doc(admin,'zms_tasks',id)));
 }
});

test('bounded sync hints are writable by managers while members remain clock-only',async()=>{
 const db=env.authenticatedContext('manager').firestore(),ref=doc(db,'zms_meta/incremental-test');
 const state={updatedAt:'2026-01-01',syncJournal:{clock:'2026-01-01',revision:'r1',batches:[{previous:null,revision:'r1',changes:{tasks:['task-id'],activities:['event-id']}}]}};
 await assertSucceeds(runTransaction(db,async tx=>{await tx.get(ref);tx.set(ref,state,{merge:true});}));
 const member=env.authenticatedContext('member').firestore(),memberRef=doc(member,'zms_meta/incremental-test');
 await assertSucceeds(updateDoc(memberRef,{updatedAt:'2026-01-02'}));
 await assertFails(updateDoc(memberRef,{syncJournal:{revision:'forged'}}));
});

test('real Firebase transactions accept merged status definitions without per-row timestamps',async()=>{
 const vm=require('node:vm');
 const c={PMS:{utils:{deepClone:value=>value===undefined?undefined:structuredClone(value)}},localStorage:{getItem:()=>null,setItem(){}}};c.window=c;
 vm.createContext(c);vm.runInContext(fs.readFileSync(path.join(__dirname,'../js/services/sync-mirror.js'),'utf8'),c);
 const mirror=c.PMS.syncMirror.create('test');
 const db=env.authenticatedContext('admin').firestore(),ref=doc(db,'zms_taskStatuses/data');
 const base={id:'todo',name:{en:'To do'},color:'#888'};
 await setDoc(ref,{items:[{...base,color:'#999'}],updatedAt:'2026-01-01'});
 await assertSucceeds(runTransaction(db,async tx=>{
  const snapshot=await tx.get(ref);
  const merged=mirror.mergeRecord(base,{...base,name:{en:'Ready'}},snapshot.data().items[0]);
  // Use native SDK validation, preserving properties (JSON serialization would hide this bug).
  const item=structuredClone(merged);
  tx.set(ref,{items:[item],updatedAt:'2026-01-02'});
 }));
 const saved=(await getDoc(ref)).data().items[0];assert.equal(saved.name.en,'Ready');assert.equal(saved.color,'#999');
 assert.equal(Object.prototype.hasOwnProperty.call(saved,'updatedAt'),false);
});

test('notification inbox entries are private and clients can only mark their own as read',async()=>{
 const inbox='zms_notification_inboxes/member/items/task-event';
 await env.withSecurityRulesDisabled(async c=>{
  await setDoc(doc(c.firestore(),inbox),{title:'Private task',read:false});
  await setDoc(doc(c.firestore(),'zms_auth_users/inbox-disabled'),{role:'member',active:false});
  await setDoc(doc(c.firestore(),'zms_notification_inboxes/inbox-disabled/items/task-event'),{read:false});
 });
 const member=env.authenticatedContext('member').firestore();
 const admin=env.authenticatedContext('admin').firestore();
 const disabled=env.authenticatedContext('inbox-disabled').firestore();
 await assertSucceeds(getDoc(doc(member,inbox)));
 await assertFails(getDoc(doc(admin,inbox)));
 await assertFails(getDoc(doc(disabled,'zms_notification_inboxes/inbox-disabled/items/task-event')));
 await assertFails(setDoc(doc(member,'zms_notification_inboxes/member/items/forged'),{read:false}));
 await assertFails(updateDoc(doc(member,inbox),{title:'Changed'}));
 await assertSucceeds(updateDoc(doc(member,inbox),{read:true}));
 await assertFails(updateDoc(doc(member,inbox),{read:false}));
 await assertFails(deleteDoc(doc(member,inbox)));
});

test('notification registration binds to the signed-in account without exposing tokens',async()=>{
 const member=env.authenticatedContext('member').firestore();
 const admin=env.authenticatedContext('admin').firestore();
 const path='zms_notification_devices/mock-fcm:token';
 await assertFails(setDoc(doc(member,path),{uid:'admin'}));
 await assertSucceeds(setDoc(doc(member,path),{uid:'member'}));
 await assertFails(getDoc(doc(admin,path)));
 await assertFails(getDocs(collection(member,'zms_notification_devices')));
 await assertFails(deleteDoc(doc(admin,path)));
 await assertSucceeds(deleteDoc(doc(member,path)));
});

test('notification event is accepted only with its matching task write in the same batch',async()=>{
 const db=env.authenticatedContext('admin').firestore();
 const task=doc(db,'zms_tasks/journal-task');
 const event=doc(db,'zms_notification_events/journal-event');
 const record={title:'Journal task',status:'todo',assignees:[],createdByCloudUid:'admin'};
 const view={...record,projectId:null,createdByPersonId:null};
 const data={taskId:'journal-task',kind:'added',task:view,createdAt:serverTimestamp()};
 await assertFails(setDoc(event,data));
 const added=writeBatch(db); added.set(task,record);added.set(event,data);
 await assertSucceeds(added.commit());
 await assertFails(getDoc(event));
 const fake=writeBatch(db);
 fake.update(task,{status:'done'});
 fake.set(doc(db,'zms_notification_events/journal-fake'),{...data,kind:'statusChanged',task:{...view,status:'done',title:'Fake'}});
 await assertFails(fake.commit());
 assert.equal((await getDoc(task)).data().status,'todo');
 const actual=writeBatch(db);actual.update(task,{status:'done'});
 actual.set(doc(db,'zms_notification_events/journal-status'),{...data,kind:'statusChanged',task:{...view,status:'done'}});
 await assertSucceeds(actual.commit());
 const deleted=writeBatch(db);deleted.delete(task);
 deleted.set(doc(db,'zms_notification_events/journal-delete'),{...data,kind:'deleted',task:{...view,status:'done'}});
 await assertSucceeds(deleted.commit());
});

test('status receipt is immutable, private and valid only together with its matching task transition',async()=>{
 const admin=env.authenticatedContext('admin').firestore();
 const member=env.authenticatedContext('member').firestore();
 const task=doc(admin,'zms_tasks/receipt-task');
 await setDoc(task,{status:'todo',createdByCloudUid:'admin'});
 const path='zms_task_save_receipts/admin/operations/operation';
 const receipt=doc(admin,path);
 const value={taskId:'receipt-task',status:'done',createdAt:serverTimestamp()};
 await assertSucceeds(getDoc(receipt));
 await assertFails(setDoc(receipt,value));
 const atomic=writeBatch(admin);
 atomic.update(task,{status:'done'});
 atomic.set(receipt,value);
 await assertSucceeds(atomic.commit());
 await assertSucceeds(getDoc(receipt));
 await assertFails(getDoc(doc(member,path)));
 await assertFails(updateDoc(receipt,{status:'todo'}));
});

test('task mutation receipts require a matching record change and cannot be read by another account',async()=>{
 const admin=env.authenticatedContext('admin').firestore();
 const member=env.authenticatedContext('member').firestore();
 const path='zms_task_mutation_receipts/admin/operations/new-task';
 const receipt=doc(admin,path);
 const task=doc(admin,'zms_tasks/unified-task');
 const body={collection:'zms_tasks',id:'unified-task',createdAt:serverTimestamp()};
 await assertFails(setDoc(receipt,body));
 const batch=writeBatch(admin);batch.set(task,{title:'Created',status:'todo',createdByCloudUid:'admin'});batch.set(receipt,body);
 await assertSucceeds(batch.commit());
 await assertSucceeds(getDoc(receipt));
 await assertFails(getDoc(doc(member,path)));
 await assertFails(setDoc(doc(admin,'zms_task_mutation_receipts/admin/operations/forged'),body));
});
