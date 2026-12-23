import { expect, test } from 'bun:test';
import type { ChatSnapshot } from './types';
import { canUnload, chatMetrics, hitPage, processLimit, searchHistory } from './workbench';
import { launchArgs, launchOptionsOf } from './launch-options';
import { blockers, brief, compareModels, contextSummary, estimate, historyKey, intersects, job, plain, readyToAccept, scope } from '../web/src/workbench/model';

function sample(): ChatSnapshot {
  return { info:{ sessionId:'session', cwd:'.', id:'a', status:'ready', approval:'always-ask' }, state:{ sessionId:'session' },
    transcript:Array.from({ length: 10_000 }, (_, i) => ({ key:String(i), message:{role:'assistant',content:'Строка '+i} })),
    commands:[], statuses:{}, widgets:{}, tools:{}, dialogs:[], subagents:{}, historyId:'h' };
}
test('search returns a bounded page for an early hit, not the entire history', async () => {
  const chat = sample();
  chat.transcript[3].message.content = [{type:'toolCall', id:'f'}, { type:'image', data:'do-not-index' }];
  chat.tools.f = { id:'f',name:'test',result:[{ type:'text', text:'Поиск' }],running:false };
  chat.partialMessage = { index:5, item:{key:'5', message:{role:'assistant',content:'ПОИСК'}} };
  const search = (query:string,start=0) => searchHistory(()=>chat,{ type:'gui_history_search', historyId:'h', query,start });
  const {hits} = await search('поиск');
  expect(hits.map(h => h.index)).toEqual([3,5]);
  expect((await search('do-not-index')).hits).toEqual([]);
  const page = hitPage(chat,{type:'gui_history_hit',historyId:'h',...hits[0]});
  expect(page.transcript.length).toBe(80);
  expect(page.transcript[5].message.content).toBe('ПОИСК');
  expect(chat.transcript[5].message.content).toBe('Строка 5');
  expect(page.tools.f.name).toBe('test');
  const first = await search('строка');
  expect(first.hits.length).toBe(200);
  expect((await search('строка',first.next)).hits[0].index).toBe(first.next!);
  expect(()=>hitPage(chat,{type:'gui_history_hit',historyId:'old',...hits[0]})).toThrow();
  expect(()=>hitPage(chat,{type:'gui_history_hit',historyId:'h',key:'other',index:3})).toThrow();
  await expect(search('')).rejects.toThrow();
  await expect(search('x',-1)).rejects.toThrow();
  await expect(search('x'.repeat(513))).rejects.toThrow();
});
test('unload skips active, pending, recovery, paused, login and unsaved state; idle monitor never mutates snapshot', () => {
  const chat = sample();
  expect(canUnload(chat)).toBe(true);
  for(const state of [{isStreaming:true},{isCompacting:true},{isSettled:false},{queuedMessageCount:1},{hasPendingAsyncWork:true},{vibe:true}]) {
    expect(canUnload({...chat,state:{sessionId:'session',...state}})).toBe(false);
  }
  expect(canUnload({...chat,info:{...chat.info,codexLogin:'fixture'}})).toBe(false);
  expect(canUnload({...chat,queueRecovery:{id:'r',items:[]}})).toBe(false);
  expect(canUnload({...chat,editorUpdate:{id:'u',text:'a'}})).toBe(false);
  expect(canUnload({...chat,agentsPaused:true})).toBe(false);
  expect(canUnload({...chat,dialogs:[{type:'ask'}]})).toBe(false);
  expect(canUnload({...chat,tools:{a:{id:'a',name:'t',running:true}}})).toBe(false);
  chat.state!.isStreaming=true;
  expect(chatMetrics(chat,Date.now()-400000,true).quietWarning).toBe(true);
  expect(chat.state?.isStreaming).toBe(true);
});
test('limits default to disabled, native budget is an explicit validated launch option', () => {
  expect(processLimit(undefined)).toBe(0);
  expect(processLimit('2')).toBe(2);
  expect(processLimit('-1')).toBe(0);
  expect(launchArgs(launchOptionsOf({maxCost:1.75}))).toEqual(['--max-cost','1.75']);
  for (const maxCost of ['1',NaN,Infinity,-1,0,1e8]) expect(()=>launchOptionsOf({maxCost})).toThrow();
});
test('board only allows independent work, locks dependencies and requires another reviewer with evidence', () => {
  const a = job('front'), b = job('back'), review = job('review',true);
  a.paths = './WEB\\src'; b.paths = 'web/src/main.ts';
  expect(intersects(a,b)).toBe(true);
  a.status='issued'; a.owner='a'; b.owner='b';
  expect(blockers(b,[a,b])).toContain('Пересечение');
  for(const path of ['WEB//src/./file.ts', './', 'web/../repo', 'web/*', 'C:\\path']) {
    b.paths = path;
    expect(intersects(a,b)).toBe(true);
  }
  b.paths = 'web/src2'; expect(blockers(b,[a,b])).toBe('');
  b.after=[a.id];expect(blockers(b,[a,b])).toContain('зависимостей');
  expect(blockers(review,[a,b,review])).toContain('реализация');
  for(const row of [a,b,review]) { row.status='done'; row.evidence='tests'; }
  review.owner='a'; expect(readyToAccept([a,b,review])).toBe(false);
  review.owner='other'; expect(readyToAccept([a,b,review])).toBe(true);
  b.evidence=''; expect(readyToAccept([a,b,review])).toBe(false);
});
test('notes isolate sessions and profiles, omit unselected clips, images and thinking; metrics group measured values', () => {
  const chat = sample();
  expect(scope(chat.info)).not.toBe(scope({...chat.info,activeProfile:'test'}));
  expect(historyKey(chat.info)).not.toBe(historyKey({...chat.info,profile:'test'}));
  expect(brief({decisions:'abc',clips:[{id:'a',include:false,text:'skip'},{id:'b',include:true,text:'abc'}]})).toBe('abc');
  expect(plain({role:'assistant',content:[{type:'thinking',thinking:'hidden'},{type:'text',text:'answer'}]})).toBe('answer');
  chat.transcript=[chat.transcript[1],chat.transcript[1]];
  chat.transcript[0].message.content='```ts\n'+'code'.repeat(30)+'\n```';
  expect(contextSummary(chat).duplicates).toBe(estimate(chat.transcript[0].message.content));
  expect(contextSummary(chat).totals['Код']).toBeGreaterThan(0);
  const a = {name:'a',id:'a',index:1,status:'completed' as const,model:'M',updatedAt:0};
  expect(compareModels([a,{...a,id:'b',tokens:100}])[0][1]).toMatchObject({runs:2,completed:2,measured:1,tokens:100});
});
