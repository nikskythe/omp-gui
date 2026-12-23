// Build first; run with COUNCIL_WEB pointing to council/web. All network and RPC requests are intercepted.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const dist=process.env.GUI_DIST || path.resolve(__dirname,'../dist'), council=process.env.COUNCIL_WEB;
const root='http://127.0.0.1:3777', target='http://127.0.0.1:4317';
const models={solver:'test-solver',judge:'test-judge',critic:'test-critic'};
(async()=>{
  const browser=await chromium.launch({headless:true,args:['--disable-background-networking']});
  try {
    const context=await browser.newContext({viewport:{width:1440,height:940},serviceWorkers:'block'});
    context.setDefaultTimeout(5000);
    const errors=[];
    context.on('page',p=>{p.on('pageerror',e=>{errors.push(e.message); console.error(e);});});
    let run;
    await context.route('**/*',route=>{
      const u=new URL(route.request().url()), pathname=u.pathname;
      if(u.origin===root){
        if(pathname==='/auth/session') return route.fulfill({json:{expiresAt:null}});
        if(pathname==='/healthz') return route.fulfill({json:{app:'omp-workspace',buildId:fs.readFileSync(path.join(dist,'index.html'),'utf8').match(/relay-build-id" content="([^"]+)/)[1]}});
        if(pathname==='/usage') return route.fulfill({json:{provider:'fixture',generatedAt:Date.now(),accounts:[]}});
        if(pathname==='/'||pathname.startsWith('/assets/')||pathname==='/relay.ico') return route.fulfill({path:path.join(dist,pathname==='/'?'index.html':pathname)});
      }
      if(u.origin===target && council){
        if(pathname==='/api/config') return route.fulfill({json:{configured:true,apiConfigured:true,models:Object.values(models),defaults:models,warnings:[],studyLimit:6,responseMinutes:10}});
        if(pathname==='/api/runs') {
          const body=route.request().postDataJSON();
          run={...body,status:'completed',stage:'decision',round:1,id:11,revision:1,started:Date.now(),working:[],tokens:20,
            messages:[{role:'judge',kind:'decision',text:'Итог из совета',at:Date.now(),round:1,verdict:'combine'}]};
          return route.fulfill({json:run});
        }
        if(pathname==='/api/runs/11') return route.fulfill({json:run});
        if(['/', '/app.js','/style.css','/agents.svg'].includes(pathname)) return route.fulfill({path:path.join(council,pathname==='/'?'index.html':pathname)});
      }
      errors.push('Unexpected request: '+u.origin+pathname);return route.abort();
    });
    await context.addInitScript(()=>{
      window.calls=[]; window.teamJobs=[];
      window.EventSource=class extends EventTarget {constructor(){super();setTimeout(()=>this.dispatchEvent(new MessageEvent('history',{data:'[]'})),30);}};
      const tabs=['a','b'].map(id=>({info:{id,sessionId:'s'+id,cwd:'project',storageId:'local',approval:'always-ask',status:'ready'},title:'Чат '+id}));
      const snapshot=id=>({info:tabs.find(t=>t.info.id===id).info,historyId:'history-'+id,historyOffset:9920,
        state:{sessionId:'s'+id,model:{provider:'fixture',id:'local'},contextUsage:{tokens:6000,contextWindow:32000}},
        subagents:{},tools:{},commands:[],statuses:{},widgets:{},dialogs:[],transcript:[
          {key:'9920',message:{role:'user',content:'Опиши проект'}},{key:'9921',message:{role:'assistant',content:'Тестовый ответ '+id}}]});
      window.WebSocket=class {
        static OPEN=1;
        constructor(){window.fixtureSocket=this;this.readyState=1; setTimeout(()=>{
          this.emit({type:'gui_hello',tabs,activeChatId:'a',cwd:'project'});
          this.emit({type:'gui_snapshot',chatId:'a',snapshot:snapshot('a')});
        },10);}
        close(){this.readyState=3;}
        emit(value){this.onmessage?.({data:JSON.stringify(value)});}
        send(raw){
          const f=JSON.parse(raw); window.calls.push(f.type);
          const {chatId:id}=f;
          let data;
          switch(f.type){
            case 'gui_get_snapshot': this.emit({type:'gui_snapshot',chatId:id,snapshot:snapshot(id)});break;
            case 'gui_release_snapshot':this.emit({type:'gui_released',chatId:id});break;
            case 'gui_archive_search': data={scanned:1,skipped:0,total:1,rows:[{id:'prev',title:'Прошлая сессия',cwd:'project',count:1,snippets:['Ответ: ключевая фраза']}]};break;
            case 'gui_history_search':data={historyId:'history-'+id,hits:[{index:4,key:'4',snippet:'ранняя строка'}]};break;
            case 'gui_history_hit':data={historyId:'history-'+id,historyOffset:0,tools:{},transcript:Array.from({length:80},(_,i)=>({key:String(i),message:{role:'user',content:i===4?'ранняя строка':'текст '+i}}))};break;
            case 'gui_process_sample':data={at:Date.now(),chats:{a:{rss:104857600,cpuMs:1300}}};break;
            case 'gui_runtime':data={stamp:performance.now(),cpuMs:40,rss:72000000,limit:8,chats:tabs.map(t=>({id:t.info.id,sessionId:t.info.sessionId,running:true,unloadable:true,queue:0,messages:9922}))};break;
            case 'gui_job': window.teamJobs.push(f);return; // manual admission for the team tests
            case 'gui_agents_catalog': data=window.roster || [];break;
            case 'gui_codex_profiles':data=[];break;
            case 'gui_list_sessions':data=tabs.map(t=>({...t.info,id:t.info.sessionId,title:t.title,updated:Date.now()}));break;
            case 'get_session_stats':data={tokens:{input:120,output:50}};break;
            case 'predict_word':data={suffix:null};break;
            default: data={};
          }
          queueMicrotask(()=>this.emit({type:'response',id:f.id,chatId:id,success:true,command:f.type,data}));
        }
      };
    });
    const page=await context.newPage();
    const button=(name,p=page)=>p.getByRole('button',{name,exact:true});
    const editor=page.getByLabel('Сообщение для ассистента',{exact:true});
    const select=async name=>button(name,page.locator('.wb nav')).click();
    const snap=async label=>{if(process.env.GUI_SCREEN) await page.screenshot({path:path.join(process.env.GUI_SCREEN,label+'.png')});};
    await page.goto(root);
    await page.locator('[data-message-key="9921"]').waitFor();
    await page.keyboard.press('Control+f');
    const find=page.getByRole('textbox',{name:'Поиск по переписке'});
    await find.fill('ранняя');await page.locator('[data-message-key="4"].search-hit').waitFor();
    assert.equal(await page.locator('[data-message-key]').count(),80);
    await find.press('Escape');await page.locator('[data-message-key="9921"]').waitFor();
    await page.keyboard.press('Control+k');await page.getByLabel('Поиск команды').fill('компактный');await page.keyboard.press('Enter');
    await page.locator('[data-compact="true"]').waitFor();
    await button('Метки: Чат a').click();await page.getByLabel('Теги',{exact:true}).fill('проверка');
    await page.getByLabel('Закрепить наверху').check();await button('Сохранить').click();
    await page.getByLabel('Найти сессию').fill('проверка');assert.equal(await page.locator('.session-history-row').count(),1);
    await button('Рабочая панель').click();await page.getByText('МБ RSS',{exact:false}).waitFor();await button('Замерить память и время CPU чатов · Windows').click();
    await page.getByText('OMP: 100 МиБ',{exact:false}).waitFor();await snap('overview');
    await select('Задачи');await page.getByLabel('Задание',{exact:true}).fill('Редактор');await button('Добавить задачу').click();
    await button('+ Независимая проверка').click();assert.ok(await button('Принять после ревью').isDisabled());
    await select('Сравнить');await page.getByLabel('Второй чат').selectOption('b');await page.locator('.wb-compare').getByText('Тестовый ответ b').waitFor();
    await button('Диалоги').click();assert.equal(await page.locator('.wb-thread').count(),2);
    await page.locator('[data-message-key="9921"]').hover();await button('Закрепить в заметках').last().click();await button('Сохранить локально').click();
    await page.getByLabel('Решения проекта').fill('Критерии');await snap('notes');
    await select('Поиск');await page.getByLabel('Текст в истории').fill('ключ');await button('Поиск в истории').click();
    await page.getByText('Ответ: ключевая фраза').waitFor();
    await page.getByLabel('По всем открытым чатам').fill('ранняя');await button('Найти во всех чатах').click();
    await page.locator('.wb-result').nth(1).click();await page.locator('[data-message-key="4"].search-hit').waitFor();await find.press('Escape');
    await page.locator('[data-message-key="9921"]').getByText('Тестовый ответ b').waitFor();
    await editor.fill('Мой черновик');
    if(council){
      await button('Совет агентов').click();await button('+ Ответ').click();
      const popup=page.waitForEvent('popup');await button('Передать черновик в совет ↗').click();
      const other=await popup;await other.locator('#compose[open]').waitFor();
      assert.equal(await other.inputValue('#task'),'Тестовый ответ b');
      assert.equal(await other.inputValue('#directory'),'');assert.equal(run,undefined);
      assert.ok(!other.url().includes('Тестовый'));
      await other.click('#create [type=submit]');other.once('dialog',d=>d.accept());
      await button('Вернуть в OMP GUI',other).click();await page.bringToFront();
      await page.getByText('Получен вердикт.',{exact:false}).waitFor();assert.equal(await editor.inputValue(),'Мой черновик');
      await button('Проверить · в черновик').click();assert.ok((await editor.inputValue()).startsWith('Мой черновик\n\n'));
      assert.ok((await editor.inputValue()).includes('Итог из совета'));await snap('council');
    }
    await page.setViewportSize({width:390,height:844});await button('Совет агентов').click();await snap('mobile');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
    await button('Закрыть рабочую панель').click();await page.keyboard.press('Control+k');await page.getByLabel('Поиск команды').waitFor();
    const calls=await page.evaluate(()=>window.calls);
    assert.equal(calls.filter(t=>['prompt','gui_create','gui_job','gui_history_page','login','logout','gui_restart'].includes(t)).length,0);
    if (council) {
      await page.reload();await page.locator('[data-message-key="9921"]').waitFor();
      await page.locator('.tab-label',{hasText:'Чат b'}).click();await page.locator('[data-message-key="9921"]').getByText('Тестовый ответ b').waitFor();
      assert.ok((await editor.inputValue()).includes('Итог из совета'));
      await editor.press('End');await editor.press('Space');await page.waitForTimeout(500);
      assert.ok(!(await page.evaluate(()=>window.calls)).some(t=>['predict_word','predict_word_feedback','gui_create','prompt'].includes(t)));
    }
    // A project-team request uses the active RPC session and never consumes the composer.
    const teamPage=await context.newPage();
    const team=teamPage.locator('.project-team');
    const create=button('Создать команду',teamPage);
    const teamEditor=teamPage.getByLabel('Сообщение для ассистента',{exact:true});
    const emit=frame=>teamPage.evaluate(f=>window.fixtureSocket.emit({chatId:'a',...f}),frame);
    await teamPage.goto(root);
    await teamPage.locator('.tab-label',{hasText:'Чат a'}).click();
    await teamPage.locator('[data-message-key="9921"]').getByText('Тестовый ответ a').waitFor();
    await create.waitFor();
    await teamEditor.fill('Не отправлять этот черновик');
    await team.locator('summary').click();
    const body=fs.readFileSync(path.resolve(__dirname,'../src/components/project-team.md'),'utf8').trim();
    assert.equal(await team.locator('pre').textContent(),body);
    for (const piece of ['.omp/agents/team-', '.omp/commands/relay-team.md', '$ARGUMENTS', 'tools: [read, grep, glob]', '/relay-team full', 'task']) assert.ok(body.includes(piece));
    assert.ok(body.length<32000);
    await team.locator('summary').click();
    await emit({type:'agent_start'});await team.getByText('Нужен свободный чат',{exact:false}).waitFor();
    assert.ok(await create.isDisabled());
    await emit({type:'agent_end'});
    await emit({type:'gui_approval_mode',mode:'yolo'});await team.getByText('Выберите режим',{exact:false}).waitFor();
    assert.ok(await create.isDisabled());
    await emit({type:'gui_approval_mode',mode:'always-ask'});
    await teamPage.waitForFunction(()=>!document.querySelector('.project-team button').disabled);
    assert.equal(await teamPage.evaluate(()=>window.teamJobs.length),0);
    if(process.env.GUI_SCREEN) await teamPage.screenshot({path:path.join(process.env.GUI_SCREEN,'team.png')});
    await create.evaluate(el=>{el.click();el.click();});
    await team.getByText('Отправляем запрос…').waitFor();
    await button('Активность',teamPage).click();await button('Каталог',teamPage).click();
    assert.ok(await create.isDisabled());
    const jobs=await teamPage.evaluate(()=>window.teamJobs);
    assert.equal(jobs.length,1);
    const job=jobs[0];
    assert.deepEqual([job.source,job.chatId,job.sourceSession,job.expectedSessionId,job.expectedProfile],['a','a','sa','sa','']);
    assert.ok(!job.images && !job.editorUpdateId);assert.equal(job.message,body);
    await teamPage.locator('.tab-label',{hasText:'Чат b'}).click();
    await teamPage.locator('[data-message-key="9921"]').getByText('Тестовый ответ b').waitFor();
    assert.ok(await create.isEnabled());
    await emit({type:'response',id:job.id,command:job.type,success:true});
    await teamPage.locator('.tab-label',{hasText:'Чат a'}).click();
    await team.getByText('Запрос принят.',{exact:false}).waitFor();
    assert.ok(await create.isDisabled());
    await emit({type:'agent_start'});
    await emit({type:'message_end',messageId:'reply',message:{role:'assistant',content:'Готово'}});
    await teamPage.evaluate(()=>{window.roster=[{name:'team-qa',source:'project',description:'Независимая проверка',patterns:[]}];});
    await emit({type:'agent_end'});
    await teamPage.getByText('team-qa',{exact:true}).waitFor();
    assert.equal(await teamEditor.inputValue(),'Не отправлять этот черновик');
    await emit({type:'available_commands_update',commands:[{name:'relay-team'}]});
    await teamPage.setViewportSize({width:390,height:844});
    if(!await team.isVisible()) await teamPage.keyboard.press('Alt+a');
    const update=button('Обновить команду',teamPage);await update.waitFor();
    assert.ok(await team.evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(process.env.GUI_SCREEN) await teamPage.screenshot({path:path.join(process.env.GUI_SCREEN,'team-mobile.png')});
    await update.click();
    const second=await teamPage.evaluate(()=>window.teamJobs[1]);
    await emit({type:'response',id:second.id,command:second.type,success:false,code:'RPC_OUTCOME_UNKNOWN',error:'unknown'});
    teamPage.once('dialog',d=>d.dismiss());await button('Повторить отправку',teamPage).click();
    assert.equal(await teamPage.evaluate(()=>window.teamJobs.length),2);
    assert.ok(!await teamPage.evaluate(()=>window.calls.some(t=>['prompt','gui_create','gui_restart'].includes(t))));
    teamPage.once('dialog',d=>d.accept());await button('Повторить отправку',teamPage).click();
    const third=await teamPage.evaluate(()=>window.teamJobs[2]);
    await emit({type:'response',id:third.id,command:third.type,success:false,error:'Чат занят'});
    await team.getByText('Чат занят').waitFor();assert.ok(await update.isEnabled());
    await teamPage.clock.install();
    await update.click();const fourth=await teamPage.evaluate(()=>window.teamJobs[3]);
    await emit({type:'response',id:fourth.id,command:fourth.type,success:true});
    await team.getByText('Запрос принят.',{exact:false}).waitFor();
    await teamPage.clock.fastForward(16000);
    await button('Повторить отправку',teamPage).waitFor();
    assert.equal(await teamPage.evaluate(()=>window.teamJobs.length),4);
    await teamPage.close();
    console.log('OK: project team prompt, busy/approval, double click, tab switch, draft, catalog refresh, mobile, lost ACK');
    assert.deepEqual(errors,[]);
    console.log('OK: 10k history, Ctrl+K, marks, notes, tasks, comparison, global search, draft, mobile, council:',!!council);
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
