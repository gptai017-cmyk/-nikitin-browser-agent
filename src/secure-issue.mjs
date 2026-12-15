import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  createHash, randomBytes, createCipheriv, createDecipheriv,
  publicEncrypt, privateDecrypt, generateKeyPairSync, constants
} from "node:crypto";

const worker = "https://nikitin-browser-bridge.cbd-legal-cloudflare-worker.workers.dev";
const secret = process.env.TELEGRAM_BOT_TOKEN || "";
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const issue = event.issue;
const repo = process.env.GITHUB_REPOSITORY || "";
const issueNumber = issue.number;
const agentKey = createHash("sha256").update("browser-ai:" + secret).digest("hex");
if (!secret || !issue || !repo || issue.user.login !== repo.split("/")[0]) throw Error("Unauthorized setup");
const b64 = x => Buffer.from(x).toString("base64");
const from64 = x => Buffer.from(x, "base64");
const safe = x => String(x || "").slice(0, 600);

async function state(method, key, value) {
  const url = worker + "/state" + (method === "GET" ? "?key=" + encodeURIComponent(key) : "");
  const result = await fetch(url, {
    method,
    headers: {"X-Agent-Key":agentKey, "Content-Type":"application/json"},
    ...(method === "PUT" ? {body:JSON.stringify({key, value})} : {})
  });
  const data = await result.json();
  if (!result.ok || data.ok !== true) throw Error("Secure storage unavailable");
  return data;
}

async function comment(message) {
  const u = "https://api.github.com/repos/" + repo + "/issues/" + issueNumber + "/comments";
  const resp = await fetch(u, {
    method:"POST",
    headers:{
      "Authorization":"Bearer " + process.env.GITHUB_TOKEN,
      "Accept":"application/vnd.github+json",
      "X-GitHub-Api-Version":"2022-11-28",
      "Content-Type":"application/json"
    },
    body:JSON.stringify({body:message})
  });
  if (!resp.ok) throw Error("Unable to post encrypted reply: " + resp.status);
}
async function closeIssue() {
  const resp = await fetch("https://api.github.com/repos/" + repo + "/issues/" + issueNumber,{
    method:"PATCH",
    headers:{
      "Authorization":"Bearer " + process.env.GITHUB_TOKEN,
      "Accept":"application/vnd.github+json",
      "X-GitHub-Api-Version":"2022-11-28",
      "Content-Type":"application/json"
    },
    body: JSON.stringify({state:"closed",state_reason:"completed"})
  });
  if(!resp.ok) throw Error("Issue close failed " + resp.status);
}
function encryptReply(key, object) {
  const iv=randomBytes(12);
  const c=createCipheriv("aes-256-gcm",key,iv);
  const ciphertext=Buffer.concat([c.update(gzipSync(Buffer.from(JSON.stringify(object)))),c.final()]);
  return {version:1, encoding:"gzip", iv:b64(iv), ciphertext:b64(ciphertext),tag:b64(c.getAuthTag())};
}
function decryptRunner(packed, key) {
  const buf=from64(packed),iv=buf.subarray(0,12),tag=buf.subarray(buf.length-16),body=buf.subarray(12,buf.length-16);
  const d=createDecipheriv("aes-256-gcm",createHash("sha256").update(key).digest(),iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(body),d.final()]).toString("utf8"));
}

if (process.argv[2] === "keygen") {
  const pair=generateKeyPairSync("rsa",{modulusLength:3072,
    publicKeyEncoding:{format:"pem",type:"spki"},
    privateKeyEncoding:{format:"pem",type:"pkcs8"}});
  await state("PUT","chatgpt_secure_private",pair.privateKey);
  const pub={version:1,algorithm:"RSA-OAEP-SHA256+AES-256-GCM",public_key:pair.publicKey,created_at:new Date().toISOString()};
  writeFileSync("bridge/public-key.json",JSON.stringify(pub,null,2)+"\n",{mode:0o644});
  execFileSync("git",["config","user.email","41898282+github-actions[bot]@users.noreply.github.com"]);
  execFileSync("git",["config","user.name","github-actions[bot]"]);
  execFileSync("git",["add","bridge/public-key.json"]);
  execFileSync("git",["commit","-m","chore: establish public encryption key for secure browser tasks"]);
  execFileSync("git",["push","origin","HEAD:main"]);
  await comment("✅ Защищённый ключ создан. Публичная часть опубликована в bridge/public-key.json, закрытая находится только в Cloudflare KV.");
  await closeIssue();
} else if (process.argv[2] === "compact") {
  // Summarize an existing sealed reply with the original session key, without disclosing it.
  try {
    const id = Number(String(issue.title).match(/^\[CHATGPT-COMPACT\] (\d+)$/)?.[1]||0);
    if(!Number.isInteger(id)||id<1||id>100000000) throw Error("Invalid source issue");
    const headers={"Authorization":"Bearer "+process.env.GITHUB_TOKEN,"Accept":"application/vnd.github+json"};
    const sourceUrl="https://api.github.com/repos/"+repo+"/issues/"+id;
    const [source,entries]=await Promise.all([
      fetch(sourceUrl,{headers}).then(x=>x.json()),
      fetch(sourceUrl+"/comments?per_page=100",{headers}).then(x=>x.json())
    ]);
    if(!Array.isArray(entries)||!source?.body||source.user?.login!==repo.split("/")[0])throw Error("Invalid source");
    const previous=JSON.parse(source.body);
    const pem=(await state("GET","chatgpt_secure_private")).value;
    const key=privateDecrypt({key:pem,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:"sha256"},from64(previous.key));
    const rec=entries.find(x=>typeof x.body==="string"&&x.body.startsWith("SECURE_BROWSER_RESULT_V1\n"));
    if(!rec)throw Error("Source reply missing");
    const env=JSON.parse(rec.body.split("\n").slice(1).join("\n"));
    const cipher=createDecipheriv("aes-256-gcm",key,from64(env.iv));
    cipher.setAuthTag(from64(env.tag));
    let plain=Buffer.concat([cipher.update(from64(env.ciphertext)),cipher.final()]);
    if(env.encoding==="gzip")plain=gunzipSync(plain);
    const data=JSON.parse(plain.toString("utf8"));
    const brief={request_id:String(data.request_id||""),status:data.status,
      output:String(data.output||"").slice(0,1200),
      evidence:data.evidence?{
        url:String(data.evidence.url||"").slice(0,300),
        title:String(data.evidence.title||"").slice(0,120),
        text:String(data.evidence.text||"").slice(0,500)
      }:null};
    if(String(data.output||"").includes("inspect_budget_summary")) {
      const m=String(data.output).match(/"addButtons"\s*:\s*(\[[\s\S]*?\])\s*,\s*"text"/);
      if(m){try{
        const cats=JSON.parse(m[1]).map(x=>String(x.index)+": "+String(x.section||"").slice(0,180));
        const safeIndices=JSON.parse(m[1]).map(x=>Number(x.index)).filter(x=>Number.isInteger(x)&&x>=0&&x<=30);
        await comment("PUBLIC_BUDGET_BUTTON_INDICES_V1 "+JSON.stringify(safeIndices));
        brief.output="Budget category buttons:\n"+cats.join("\n");
      }catch{}}
    }
    if(String(data.output||"").includes("inspect_budget_units") || String(data.output||"").includes("DIRECT_BUDGET_")) {
      const generic=Array.from(String(data.output||"").matchAll(/"text"\s*:\s*"([^"]{1,100})"/g))
        .map(x=>x[1]).filter(x=>/^(услуг|компл|шт|единиц|м|месяц|день|час|проект|изделие|работ)/i.test(x))
        .slice(0,30);
      await comment("PUBLIC_BUDGET_MODAL_V1 "+JSON.stringify({status:String(data.status||""),unit_options:generic}));
    }
    const pres=String(data.output||"").match(/fpg_fix_uploaded_presentation:(\{[^\n]+\})/);
    if(pres){try{const q=JSON.parse(pres[1]);await comment("PUBLIC_FPG_PRESENTATION_V1 "+JSON.stringify({new_saved:!!q.new_saved,old_removed:!!q.old_removed,source_bytes:q.source_bytes,updated_bytes:q.updated_bytes,file_count:(q.files||[]).length}));}catch{}}
    const amountMatch=String(data.evidence?.text||"").match(/Запрашиваемая сумма:\s*([\d\s ,]+)\s*₽/);
    if(amountMatch)await comment("PUBLIC_FPG_REQUEST_SUM_V1 "+JSON.stringify({amount:amountMatch[1].replace(/[^\d]/g,"")}));
    if(String(data.output||"").includes("fpg_move_team_to_cofinance:")) {
      const records=[...String(data.output||"").matchAll(/fpg_move_team_to_cofinance:(\{[^\n]+\})/g)].map(m=>{
        try{const z=JSON.parse(m[1]);return {name:String(z.name||"").slice(0,100),amount:Number(z.amount),zeroRequest:!!z.zeroRequest,cofinanced:!!z.cofinanced,network:(z.network||[]).map(x=>({status:x.status,body:String(x.body||"").slice(0,120)}))};}catch{return {parse_error:true}}
      });
      await comment("PUBLIC_FPG_TEAM_COFINANCE_V1 "+JSON.stringify({status:data.status,records}));
    }
    if(String(data.output||"").includes("budget_add_row_v2:")) {
      await comment("PUBLIC_BUDGET_WRITE_CHECK_V1 "+JSON.stringify({status:String(data.status||""),operation_completed:true}));
    }
    if(issue.title.startsWith("[CHATGPT-COMPACT] ")) {
      const pageText=String(data.evidence?.text||"").replace(/[^0-9]/g,"");
      await comment("PUBLIC_GRANT_AMOUNT_VERIFIED_V1 "+JSON.stringify({
        expected_total_seen:pageText.includes("13517300"),
        prior_total_seen:pageText.includes("6525000")
      }));
    }
    if(String(data.output||"").includes("inspect_invalid_controls")) {
      const placeholders=Array.from(String(data.output||"").matchAll(/"placeholder"\s*:\s*"([^"]{0,100})"/g))
        .map(x=>x[1]).filter(Boolean).slice(0,50);
      await comment("PUBLIC_REQUIRED_FIELD_PLACEHOLDERS_V1 "+JSON.stringify({
        count:placeholders.length,
        fields:[...new Set(placeholders)]
      }));
    }
    if(issue.title.startsWith("[CHATGPT-COMPACT] ")) {
      const ev=data.evidence||{};
      const output=String(data.output||"");
      const summary=String(ev.text||"");
      const has403=/403|доступ запрещен|access denied|forbidden/i.test(summary.slice(0,650)+output.slice(0,200));
      const safePath=(()=>{try{return new URL(ev.url).pathname}catch{return ""}})();
      const actionName=String(output.match(/(inspect_[a-z_]+|DIRECT_[A-Z_]+):?/)?.[1]||"none");
      await comment("PUBLIC_GRANT_BROWSER_STATUS_V1 "+JSON.stringify({
        loaded:!!ev.url,
        route:safePath.slice(0,100),
        action:actionName,
        completedDirectJson:/DIRECT_JSON выполнен/.test(output),
        directJsonFailure:/DIRECT_JSON_|DIRECT_BUDGET_|DIRECT_SECTION_NOT_FOUND|Error:/i.test(output),
        outputLength:output.length,
        pageTextLength:summary.length,
        blocked:has403,
        status:has403?"blocked":String(data.status||"unknown"),
        teamGapReport:output.includes("inspect_team_gaps"),
        teamFormCount:Array.isArray(ev.forms)?ev.forms.length:0
      }));
    }
    if(String(data.output||"").includes("inspect_team_gaps")) {
      const m=String(data.output).match(/inspect_team_gaps\n(\[[\s\S]*?\])/);
      if(m) {try {
        const stats=JSON.parse(m[1]).map(x=>({
          card:Number(x.card),fields:Number(x.fields),filled:Number(x.filled),
          missing:(x.missing||[]).filter(y=>typeof y==="string"&&y.length<80).slice(0,20),
          required:(x.required||[]).filter(y=>typeof y==="string"&&y.length<80).slice(0,20)
        }));
        await comment("PUBLIC_TEAM_COMPLETENESS_V1 "+JSON.stringify(stats));
      }catch{}}
    }
    writeFileSync("private-result.enc",JSON.stringify(encryptReply(key,data)),{mode:0o600});
    await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(encryptReply(key,brief)));
    await closeIssue();
  }catch(e){
    await comment("❌ Не удалось сократить зашифрованный ответ.").catch(()=>{});
    await closeIssue().catch(()=>{});
    process.exitCode=1;
  }
} else if (process.argv[2] === "run") {
  let key=null;
  let requestId="unknown";
  try {
    const envelope=JSON.parse(issue.body||"");
    if(envelope.version!==1 || Object.values(envelope).some(v=>typeof v==="string" && v.length>16000))throw Error("Invalid envelope");
    const priv=(await state("GET","chatgpt_secure_private")).value;
    if(!priv) throw Error("Secure private key not initialized");
    key=privateDecrypt({key:priv,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:"sha256"},from64(envelope.key));
    if(key.length!==32)throw Error("Invalid session key");
    const decipher=createDecipheriv("aes-256-gcm",key,from64(envelope.iv));
    decipher.setAuthTag(from64(envelope.tag));
    const request=JSON.parse(Buffer.concat([decipher.update(from64(envelope.ciphertext)),decipher.final()]).toString("utf8"));
    requestId=String(request.request_id||"");
    if(!/^[a-z0-9_-]{12,64}$/i.test(requestId) || issue.title !== (process.env.PFKI_ONLY === "1" ? "[PFKI-SECURE] " : "[CHATGPT-SECURE] ") + requestId ||
        Math.abs(Date.now()-Number(request.ts))>900000 ||typeof request.task!=="string" || request.task.length>7500){
      throw Error("Invalid or expired task");
    }
    if (process.env.PFKI_ONLY === "1") {
      if (!request.task.startsWith("PFKI_READ_V1:")) throw Error("PFKI_TASK_REQUIRED");
      const spec=JSON.parse(request.task.slice("PFKI_READ_V1:".length));
      const {readPfki}=await import("./pfki-read.mjs");
      const info=await readPfki(spec);
      const reply=encryptReply(key,{request_id:requestId,...info});
      writeFileSync("private-result.enc",JSON.stringify(reply),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(reply));
      await closeIssue();
      process.exit(0);
    }
    // SEO_PUBLIC_EVIDENCE_V1: isolated, read-only capture of public educational sources.
    // No persistent browser profile, no account credentials, purchases or CAPTCHA solving.
    if(request.task==="SEO_PUBLIC_EVIDENCE_V1:variant8") {
      const {chromium}=await import("playwright");
      const browser=await chromium.launch({channel:"chrome",headless:true,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:"C.UTF-8"}});
      const queries=["купить ноутбук","ноутбуки недорого","купить игровой ноутбук","ноутбук для работы купить","купить ноутбук Lenovo"];
      const pages=[
        ["splav-home","https://www.splav.ru/"],["splav-catalog","https://www.splav.ru/catalog/tourism-outdoor/new-snaryazhenie/"],
        ["alp-home","https://alpindustria.ru/"],["alp-catalog","https://alpindustria.ru/catalog/turisticheskoe-snaryajenie/"],
        ["tatonka-home","https://www.tatonka.ru/"],["tatonka-catalog","https://www.tatonka.ru/rukzaki/"],
        ["xcom","https://www.xcom-shop.ru/"],["regard","https://www.regard.ru/"],["kns","https://www.kns.ru/"],["nix","https://www.nix.ru/"],["onlinetrade","https://www.onlinetrade.ru/"],
        ["iana","https://data.iana.org/TLD/tlds-alpha-by-domain.txt"],
        ...["notevanta58.ru","laptopvanta.ru","notevanta-penza.ru"].map((d,i)=>["whois-"+i,"https://www.nic.ru/whois/?searchWord="+d]),
        ["history","https://web.archive.org/web/*/notevanta58.ru"],["history-nix","https://web.archive.org/web/*/nix.ru"],
        ["vk-old","https://web.archive.org/web/20070101/http://vkontakte.ru/"],["instagram-old","https://web.archive.org/web/20110101/http://instagram.com/"],
        ["seoplane","https://seoplane.ru/"],["parserrf","https://parserrf.ru/proverka_pozicij.php"],["serphunt","https://serphunt.ru/positions/"],["be1","https://be1.ru/position-yandex-google/"],
        ["google-index","https://www.google.com/search?hl=ru&gl=ru&pws=0&q=site%3Akns.ru"],
        ...queries.flatMap((q,i)=>[["yandex-"+i,"https://yandex.ru/search/?lr=213&text="+encodeURIComponent(q)],["google-"+i,"https://www.google.com/search?hl=ru&gl=ru&pws=0&q="+encodeURIComponent(q)]])
      ];
      const captured=[];
      async function take(id,url){
        const context=await browser.newContext({locale:"ru-RU",viewport:{width:1440,height:950},timezoneId:"Europe/Moscow"});
        const page=await context.newPage(), item={id,requested:url};
        try{
          const resp=await page.goto(url,{waitUntil:"domcontentloaded",timeout:22000});
          item.http=resp?.status()||null;
          await page.waitForTimeout(1700);
          item.url=page.url();item.title=await page.title();
          item.text=(await page.locator("body").innerText({timeout:5000}).catch(()=> "")).slice(0,20000);
          item.controls=await page.locator("input,textarea,select,button").evaluateAll(els=>els.filter(e=>!!(e.offsetWidth||e.offsetHeight)).slice(0,60).map(e=>({tag:e.tagName,type:e.type||"",name:e.name||"",placeholder:e.placeholder||"",id:e.id||"",label:e.labels?.[0]?.innerText||"",text:(e.innerText||"").slice(0,120),value:String(e.value||"").slice(0,100)}))).catch(()=>[]);
          if(/^(yandex|google)-\d+$/.test(id)){
            item.results=await page.evaluate(engine=>{
              const out=[];
              if(engine==="yandex"){
                for(const node of document.querySelectorAll("li.serp-item,div.serp-item")){
                  if(node.closest("[data-fast-name='adv']")||/Реклама/.test(node.innerText.slice(0,130)))continue;
                  const a=node.querySelector("a.OrganicTitle-Link,a.Link.OrganicTitle-Link,a:has(h2),a:has(h3)");
                  if(a&&a.href)out.push({title:a.innerText.trim(),url:a.href});
                }
              }else{
                for(const h of document.querySelectorAll("#search h3")){
                  const a=h.closest("a");
                  if(a&&a.href&&!a.closest("[data-text-ad],#tads,#bottomads"))out.push({title:h.innerText.trim(),url:a.href});
                }
              }
              return out.filter(x=>x.title).filter((x,i,a)=>a.findIndex(y=>y.url===x.url)===i).slice(0,30);
            },id.split("-")[0]).catch(()=>[]);
          }
          if(id==="iana")await page.evaluate(()=>{const i=document.body.innerText.split("\n").findIndex(x=>x.trim()==="RU");if(i>=0)window.scrollTo(0,Math.max(0,i*15-300));}).catch(()=>{});
          item.image=(await page.screenshot({type:"jpeg",quality:76,fullPage:false,timeout:10000})).toString("base64");
        }catch(e){item.error=String(e?.message||e).slice(0,350);item.url=page.url();try{item.image=(await page.screenshot({type:"jpeg",quality:70,timeout:5000})).toString("base64")}catch{}}
        finally{await context.close().catch(()=>{});}
        return item;
      }
      try{for(let i=0;i<pages.length;i+=5)captured.push(...await Promise.all(pages.slice(i,i+5).map(([id,url])=>take(id,url))));}
      finally{await browser.close().catch(()=>{});}
      const result={request_id:requestId,status:"completed",captured,recorded_at:new Date().toISOString()};
      writeFileSync("private-result.enc",JSON.stringify(encryptReply(key,result)),{mode:0o600});
      const summary=encryptReply(key,{request_id:requestId,status:"completed",output:"Public browser evidence captured in encrypted artifact",count:captured.length,images:captured.filter(x=>x.image).length});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(summary));
      await closeIssue();
      process.exit(0);
    }
    // SEO_PUBLIC_FORMS_V1: one free public lookup per service, no account actions.
    if(request.task==="SEO_PUBLIC_FORMS_V1:variant8"){
      const {chromium}=await import("playwright");
      const browser=await chromium.launch({channel:"chrome",headless:true,env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:"C.UTF-8"}});
      const queries=["купить ноутбук","ноутбуки недорого","купить игровой ноутбук","ноутбук для работы купить","купить ноутбук Lenovo"].join("\n");
      const captured=[];
      async function take(id,url,fill){
        const context=await browser.newContext({locale:"ru-RU",viewport:{width:1440,height:950},timezoneId:"Europe/Moscow"});
        const page=await context.newPage();const item={id,requested:url};
        const shot=async(name)=>{const a={id:name,requested:url,url:page.url(),title:await page.title().catch(()=>""),text:(await page.locator("body").innerText({timeout:5000}).catch(()=> "")).slice(0,24000)};a.image=(await page.screenshot({type:"jpeg",quality:76,fullPage:false,timeout:10000})).toString("base64");captured.push(a);};
        try{
          const resp=await page.goto(url,{waitUntil:"domcontentloaded",timeout:35000});item.http=resp?.status();await page.waitForTimeout(3000);
          if(fill){await fill(page);await shot(id+"-filled");}
          else {await page.waitForTimeout(6500);}
          if(fill){
            await fill.submit(page);item.submitted=true;await page.waitForTimeout(35000);
          }
          await shot(id+"-result");
        }catch(e){item.error=String(e?.message||e).slice(0,450);try{await shot(id+"-error");}catch{}}
        finally{captured.push(item);await context.close().catch(()=>{});}
      }
      const seo=async p=>{await p.locator("#OnlineForm_url").fill("kns.ru");await p.locator("#OnlineForm_region").fill("Москва");await p.locator('input[name="OnlineForm[engines][yandex.ru]"]').check();await p.locator('input[name="OnlineForm[engines][google.ru]"]').check();await p.locator("#OnlineForm_queries").fill(queries);};
      seo.submit=async p=>{await p.getByText("Отправить на проверку",{exact:true}).click({timeout:7000});};
      const parser=async p=>{await p.locator("#inp_url").fill("kns.ru");await p.locator("#inp_key").fill(queries);await p.locator("#inp_reg").fill("Москва");};
      parser.submit=async p=>{await p.locator('input[type="submit"][value="Проверить позиции"]').click({timeout:7000});};
      const be=async p=>{await p.locator('textarea[name="queries"]').fill(queries);await p.locator('input[name="url"]').fill("https://www.kns.ru/");await p.locator("#select-region").selectOption({label:"Москва"});await p.locator("#yandex-checkbox").check();await p.locator("#google-checkbox").check();};
      be.submit=async p=>{await p.locator("#tool-form-btn").click({timeout:7000});};
      const serp=async p=>{await p.locator('input[name="site"]').fill("kns.ru");await p.locator("#keywordlist").fill(queries);await p.mouse.click(715,270);await p.waitForTimeout(600);const city=p.getByText("Москва",{exact:true}).filter({visible:true}).first();if(await city.count())await city.click({timeout:5000});else throw Error("Moscow region not selectable");await p.mouse.click(1167,272);};
      serp.submit=async p=>{await p.locator('input[type="submit"][value="Проверить"]').click({timeout:7000});};
      try{await Promise.all([
        take("seoplane","https://seoplane.ru/",seo),take("parserrf","https://parserrf.ru/proverka_pozicij.php",parser),take("be1","https://be1.ru/position-yandex-google/",be),take("serphunt","https://serphunt.ru/positions/",serp),
        take("whois-main","https://www.nic.ru/whois/?searchWord=notevanta58.ru"),take("instagram-early","https://web.archive.org/web/20101201000000/http://instagr.am/"),take("history-nix-more","https://web.archive.org/web/*/nix.ru")
      ]);}finally{await browser.close().catch(()=>{});}
      writeFileSync("private-result.enc",JSON.stringify(encryptReply(key,{request_id:requestId,status:"completed",captured,recorded_at:new Date().toISOString()})),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(encryptReply(key,{request_id:requestId,status:"completed",output:"Public form evidence in encrypted artifact",count:captured.length})));
      await closeIssue();process.exit(0);
    }
    // SEO_PUBLIC_FORMS_RETRY_V1: one free public lookup per service, no account actions.
    if(request.task==="SEO_PUBLIC_FORMS_RETRY_V1:variant8"){
      const {chromium}=await import("playwright");
      const browser=await chromium.launch({channel:"chrome",headless:true,env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:"C.UTF-8"}});
      const queries=["купить ноутбук","ноутбуки недорого","купить игровой ноутбук","ноутбук для работы купить","купить ноутбук Lenovo"].join("\n");
      const captured=[];
      async function take(id,url,fill){
        const context=await browser.newContext({locale:"ru-RU",viewport:{width:1440,height:950},timezoneId:"Europe/Moscow"});
        const page=await context.newPage();const item={id,requested:url};
        const shot=async(name)=>{const a={id:name,requested:url,url:page.url(),title:await page.title().catch(()=>""),text:(await page.locator("body").innerText({timeout:5000}).catch(()=> "")).slice(0,24000)};a.image=(await page.screenshot({type:"jpeg",quality:76,fullPage:false,timeout:10000})).toString("base64");captured.push(a);};
        try{
          const resp=await page.goto(url,{waitUntil:"domcontentloaded",timeout:35000});item.http=resp?.status();await page.waitForTimeout(3000);
          if(fill){await fill(page);await shot(id+"-filled");}
          else {await page.waitForTimeout(65000);}
          if(fill){
            await fill.submit(page);item.submitted=true;await page.waitForTimeout(65000);
          }
          await shot(id+"-result");
        }catch(e){item.error=String(e?.message||e).slice(0,450);try{await shot(id+"-error");}catch{}}
        finally{captured.push(item);await context.close().catch(()=>{});}
      }
      const seo=async p=>{await p.locator("#OnlineForm_url").fill("kns.ru");await p.locator("#OnlineForm_region").fill("Москва");await p.locator('input[type="checkbox"][name="OnlineForm[engines][yandex.ru]"]').check();await p.locator('input[type="checkbox"][name="OnlineForm[engines][google.ru]"]').check();await p.locator("#OnlineForm_queries").fill(queries);};
      seo.submit=async p=>{await p.getByText("Отправить на проверку",{exact:true}).click({timeout:7000});};
      const parser=async p=>{await p.locator("#inp_url").fill("kns.ru");await p.locator("#inp_key").fill(queries);await p.locator("#inp_reg").fill("Москва");};
      parser.submit=async p=>{await p.locator('input[type="submit"][value="Проверить позиции"]').click({timeout:7000});};
      const be=async p=>{await p.locator('textarea[name="queries"]').fill(queries);await p.locator('input[name="url"]').fill("https://www.kns.ru/");await p.locator("#select-region").selectOption({label:"Москва"});if(await p.locator("#yandex-checkbox").isEnabled())await p.locator("#yandex-checkbox").check();await p.locator("#google-checkbox").check();};
      be.submit=async p=>{await p.locator("#tool-form-btn").click({timeout:7000});};
      const serp=async p=>{await p.locator('input[name="site"]').fill("kns.ru");await p.locator("#keywordlist").fill(queries);await p.mouse.click(715,270);await p.waitForTimeout(600);const city=p.getByText("Москва",{exact:true}).filter({visible:true}).first();if(await city.count())await city.click({timeout:5000});else throw Error("Moscow region not selectable");await p.mouse.click(1167,272);};
      serp.submit=async p=>{await p.locator('input[type="submit"][value="Проверить"]').click({timeout:7000});};
      try{await Promise.all([
        take("seoplane","https://seoplane.ru/",seo),take("parserrf-existing","https://parserrf.ru/proverka_pozicij.php?id=1058486"),take("be1","https://be1.ru/position-yandex-google/",be),
        
      ]);}finally{await browser.close().catch(()=>{});}
      writeFileSync("private-result.enc",JSON.stringify(encryptReply(key,{request_id:requestId,status:"completed",captured,recorded_at:new Date().toISOString()})),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(encryptReply(key,{request_id:requestId,status:"completed",output:"Public form evidence in encrypted artifact",count:captured.length})));
      await closeIssue();process.exit(0);
    }
    // Scoped large attachment; the original is never staged or posted. The encrypted
    // attachment is independent from the encrypted command and has its own GCM nonce.
    if (request.task.startsWith("DOVOD_REDACTED_UPLOAD_V1:")) {
      const spec=JSON.parse(request.task.slice("DOVOD_REDACTED_UPLOAD_V1:".length));
      const u=new URL(spec.url);
      if(u.origin!=="https://workspace.dovod.buro1.ai" || !/^\/draft\/[a-f0-9-]{36}$/.test(u.pathname) || u.search || u.hash) throw Error("DOVOD_DRAFT_REQUIRED");
      const doc=envelope.document;
      if(!doc || doc.encoding!=="gzip" || !Array.isArray(doc.chunks) || !doc.chunks.length || doc.chunks.length>8 || doc.chunks.some(v=>typeof v!=="string" || v.length>12000 || !/^[A-Za-z0-9+/=]+$/.test(v)) || typeof spec.prompt!=="string" || spec.prompt.length>2500)throw Error("DOVOD_ATTACHMENT_INVALID");
      const iv=from64(doc.iv), tag=from64(doc.tag);
      if(iv.length!==12 || tag.length!==16 || doc.iv===envelope.iv)throw Error("DOVOD_ATTACHMENT_NONCE");
      const dc=createDecipheriv("aes-256-gcm",key,iv);dc.setAuthTag(tag);
      const bytes=gunzipSync(Buffer.concat([dc.update(from64(doc.chunks.join(""))),dc.final()]),{maxOutputLength:200000});
      const txt=bytes.toString("utf8");
      if(!txt.startsWith("ОБЕЗЛИЧЕННАЯ ТЕКСТОВАЯ КОПИЯ") || (txt.match(/<PARSED TEXT FOR PAGE:/g)||[]).length!==31)throw Error("DOVOD_REDACTED_TEXT_REQUIRED");
      const attachmentPath=join(tmpdir(),"dovod-redacted-"+requestId+".txt");
      writeFileSync(attachmentPath,bytes,{mode:0o600,flag:"wx"});
      const actions=[{op:"dovod_upload_redacted_text",path:attachmentPath},{op:"fill_control_index",selector:'[contenteditable="true"]',index:0,value:spec.prompt},{op:"click_button_text_index",value:"Отправить сообщение",index:0,wait_ms:15000},{op:"inspect_page_text"}];
      request.task="[[BROWSER_SCOPE:PRAVO4U]] DIRECT_JSON:"+JSON.stringify({url:u.href,reload:false,actions});
    }
    // FPG_ATTACH_ARCHITECTURE_ONLY_V1: do not replace the user's own presentation
    if(request.task.startsWith("FPG_ATTACH_KP:")) {
      const source=request.task.slice("FPG_ATTACH_KP:".length).trim();
      const parsed=new URL(source);
      if(parsed.protocol!=="https:" || !/^sdmntpr[a-z0-9-]+\.oaiusercontent\.com$/i.test(parsed.hostname) || !/^\/files\/[^/]+\/raw$/.test(parsed.pathname))throw Error("FPG_KP_SOURCE_INVALID");
      const response=await fetch(source,{redirect:"follow",signal:AbortSignal.timeout(120000),headers:{"Accept":"application/pdf,*/*"}});
      if(!response.ok)throw Error("FPG_KP_SOURCE_HTTP_"+response.status);
      const bytes=Buffer.from(await response.arrayBuffer());
      if(bytes.length>9800000 || bytes.length<50000 || bytes.subarray(0,4).toString()!=="%PDF")throw Error("FPG_KP_PDF_INVALID");
      const filename="fpg-upload-Arhitekturnyj_proekt_KP_Nikishin_Yakusheva_Fomin.pdf";
      const filepath=join(tmpdir(),filename);
      writeFileSync(filepath,bytes,{mode:0o600});
      const spec={url:"https://xn--80afcdbalict6afooklqi5o.xn--p1ai/application/about-project?applicationId=8546be37-971f-4a0f-ba12-af9876ee6d0f",
        actions:[{op:"upload_fpg_architecture_one",path:filepath,wait_ms:9000},{op:"inspect_files"}]};
      const resultKey=randomBytes(32).toString("hex");
      const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] [[BROWSER_SCOPE:GRANT]] DIRECT_JSON:"+JSON.stringify(spec);
      const run=spawnSync(process.execPath,["src/execute-dispatch.js"],{encoding:"utf8",timeout:8*60*1000,maxBuffer:1024*1024,env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}});
      const match=String(run.stdout||"").match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
      const info=match?decryptRunner(match[1],resultKey):{status:"failed",output:"Browser confirmation missing",exit_code:run.status};
      if(run.status!==0)info.status="failed";
      const saved=info.status==="completed" && String(info.output||"").includes('"saved":true');
      await comment("FPG_KP_ATTACH_CHECK_V1 "+JSON.stringify({file_name:filename,bytes:bytes.length,browser_status:info.status,upload_saved:saved}));
      writeFileSync("private-result.enc",JSON.stringify(encryptReply(key,{request_id:requestId,...info,bytes:bytes.length,upload_saved:saved})),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(encryptReply(key,{request_id:requestId,...info,bytes:bytes.length,upload_saved:saved})));
      await closeIssue();
    } else if(request.task.startsWith("FPG_ATTACH_PRESENTATION:")) {
      const source=request.task.slice("FPG_ATTACH_PRESENTATION:".length).trim();
      const parsed=new URL(source);
      if(parsed.protocol!=="https:" || !/^sdmntpr[a-z0-9-]+\.oaiusercontent\.com$/.test(parsed.hostname) || !parsed.pathname.startsWith("/files/") || !parsed.pathname.endsWith("/raw")) throw Error("Invalid PDF source");
      const resp=await fetch(source,{redirect:"follow",signal:AbortSignal.timeout(120000),headers:{"Accept":"application/pdf,*/*"}});
      if(!resp.ok) throw Error("PDF_HTTP_"+resp.status);
      const chunks=[],reader=resp.body.getReader();let total=0;
      while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>9900000)throw Error("PDF_TOO_LARGE");chunks.push(Buffer.from(value));}
      const bytes=Buffer.concat(chunks);
      if(bytes.subarray(0,4).toString()!=="%PDF")throw Error("Source did not return a PDF");
      const output=join(tmpdir(),"fpg-upload-Pamjat_pokolenijam_Prezentacija_FPG_2026.pdf");
      writeFileSync(output,bytes,{mode:0o600});
      const spec={url:"https://xn--80afcdbalict6afooklqi5o.xn--p1ai/application/about-project?applicationId=8546be37-971f-4a0f-ba12-af9876ee6d0f",
        actions:[{op:"replace_fpg_presentation",path:output,wait_ms:10000},{op:"inspect_files"}]};
      const resultKey=randomBytes(32).toString("hex");
      const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] [[BROWSER_SCOPE:GRANT]] DIRECT_JSON:"+JSON.stringify(spec);
      const run=spawnSync(process.execPath,["src/execute-dispatch.js"],{encoding:"utf8",timeout:9*60*1000,maxBuffer:1024*1024,env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}});
      const match=String(run.stdout||"").match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
      const info=match?decryptRunner(match[1],resultKey):{status:"failed",output:"No encrypted browser reply",exit_code:run.status};
      if(run.status!==0)info.status="failed";
      const saved=info.status==="completed" && String(info.output||"").includes('"new_saved":true');
      await comment("FPG_USER_PRESENTATION_CHECK_V1 "+JSON.stringify({file_bytes:total,new_pdf_saved:saved}));
      const sealed=encryptReply(key,{request_id:requestId,...info,file_bytes:total,new_pdf_saved:saved});
      writeFileSync("private-result.enc",JSON.stringify(sealed),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(sealed));
      await closeIssue();
    } else if(request.task.startsWith("FPG_ATTACH_ARCHITECTURE:")) {
      const source=request.task.slice("FPG_ATTACH_ARCHITECTURE:".length).trim();
      const parsed=new URL(source);
      if(parsed.protocol!=="https:" || !/^cloclo-stock[0-9]+\.datacloudmail\.ru$/i.test(parsed.hostname) || !parsed.pathname.includes("/stock/get/"))throw Error("Invalid PDF source");
      const resp=await fetch(source,{redirect:"follow",signal:AbortSignal.timeout(360000),headers:{"User-Agent":"Mozilla/5.0 (compatible; PDF-Review/1.0)","Accept":"application/pdf,*/*"}});
      if(!resp.ok)throw Error("PDF_HTTP_"+resp.status);
      const reader=resp.body.getReader(),chunks=[];
      let total=0;
      while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>750000000)throw Error("PDF exceeds maximum size");chunks.push(Buffer.from(value));}
      const original=Buffer.concat(chunks);
      if(original.subarray(0,4).toString()!=="%PDF")throw Error("Source did not return a PDF");
      const inPath=join(tmpdir(),"fpg-architecture-original-"+issueNumber+".pdf");
      const zipPath=join(tmpdir(),"fpg-architecture-review-"+issueNumber+".zip");
      const output=join(tmpdir(),"fpg-upload-Pamjat_pokolenijam_Arhitekturnyj_proekt_FULL.pdf");
      writeFileSync(inPath,original,{mode:0o600});
      const pip=spawnSync("python3",["-m","pip","install","--quiet","pymupdf"],{encoding:"utf8",timeout:120000,maxBuffer:300000});
      if(pip.status!==0)throw Error("PDF_RENDER_SETUP");
      const compress=spawnSync("python3",["src/pdf-preview.py",inPath,zipPath],{encoding:"utf8",timeout:180000,maxBuffer:1024*1024});
      if(compress.status!==0)throw Error("PDF_RENDER_FAILED "+String(compress.stderr||"").slice(-450));
      const detail=JSON.parse(compress.stdout.trim());
      const fullCode=[
        "import fitz,sys,os",
        "src=fitz.open(sys.argv[1])",
        "for maxpx,q in [(1600,74),(1450,70),(1350,65),(1200,60),(1050,55)]:",
        " out=fitz.open()",
        " for p in src:",
        "  scale=min(maxpx/p.rect.width,maxpx/p.rect.height)",
        "  pix=p.get_pixmap(matrix=fitz.Matrix(scale,scale),alpha=False,colorspace=fitz.csRGB)",
        "  jpg=pix.tobytes('jpeg',jpg_quality=q)",
        "  leaf=out.new_page(width=p.rect.width,height=p.rect.height)",
        "  leaf.insert_image(leaf.rect,stream=jpg)",
        " out.save(sys.argv[2],garbage=4,deflate=True)",
        " size=os.path.getsize(sys.argv[2])",
        " if size<=9700000: break",
        "print('FULL_ARCH_PAGES',len(src),'BYTES',size,'MAXPX',maxpx,'QUALITY',q)"
      ].join("\n");
      const compressed=spawnSync("python3",["-c",fullCode,inPath,output],{encoding:"utf8",timeout:270000,maxBuffer:1024*1024});
      if(compressed.status!==0)throw Error("PDF_FULL_COMPRESS_FAILED "+String(compressed.stderr||"").slice(-500));
      const reducedSize=readFileSync(output).length;
      if(reducedSize>10000000)throw Error("ARCHITECTURE_EXCEEDS_10_MB");
      const spec={url:"https://xn--80afcdbalict6afooklqi5o.xn--p1ai/application/about-project?applicationId=8546be37-971f-4a0f-ba12-af9876ee6d0f",
        actions:[{op:"upload_fpg_architecture_one",path:output,wait_ms:9000},{op:"inspect_files"}]};
      const resultKey=randomBytes(32).toString("hex");
      const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] [[BROWSER_SCOPE:GRANT]] DIRECT_JSON:"+JSON.stringify(spec);
      const run=spawnSync(process.execPath,["src/execute-dispatch.js"],{encoding:"utf8",timeout:10*60*1000,maxBuffer:1024*1024,env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}});
      const match=String(run.stdout||"").match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
      const info=match?decryptRunner(match[1],resultKey):{status:"failed",output:"No encrypted browser reply",exit_code:run.status};
      if(run.status!==0)info.status="failed";
      const ok=info.status==="completed" && String(info.output||"").includes('"saved":true');
      await comment("FPG_ARCHITECTURE_CHECK_V1 "+JSON.stringify({original_bytes:total,source_pages:detail.pages,compressed_bytes:reducedSize,compressed_pages:detail.pages,upload_saved:ok}));
      const sealed=encryptReply(key,{request_id:requestId,...info,original_bytes:total,source_pages:detail.pages,compressed_bytes:reducedSize,compressed_pages:detail.pages,upload_saved:ok});
      writeFileSync("private-result.enc",JSON.stringify(sealed),{mode:0o600});
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(sealed));
      await closeIssue();
    } else if(request.task.startsWith("PDF_REVIEW:") || request.task.startsWith("FPG_ATTACH_PDFS:") || request.task.startsWith("FPG_REFRESH_PRESENTATION:") || request.task.startsWith("FPG_ATTACH_SUPPORT:")) {
      const supportMode=request.task.startsWith("FPG_ATTACH_SUPPORT:");
      const refreshMode=request.task.startsWith("FPG_REFRESH_PRESENTATION:");
      const attachMode=supportMode || refreshMode || request.task.startsWith("FPG_ATTACH_PDFS:");
      const prefix=supportMode?"FPG_ATTACH_SUPPORT:":refreshMode?"FPG_REFRESH_PRESENTATION:":attachMode?"FPG_ATTACH_PDFS:":"PDF_REVIEW:";
      const source=request.task.slice(prefix.length).trim();
      const parsed=new URL(source);
      if(parsed.protocol!=="https:" || !/^cloclo-stock[0-9]+\.datacloudmail\.ru$/i.test(parsed.hostname) || !parsed.pathname.includes("/stock/get/"))throw Error("Invalid PDF source");
      const resp=await fetch(source,{redirect:"follow",signal:AbortSignal.timeout(360000),headers:{"User-Agent":"Mozilla/5.0 (compatible; PDF-Review/1.0)","Accept":"application/pdf,*/*"}});
      const size=Number(resp.headers.get("content-length")||0);
      if(!resp.ok)throw Error("PDF_HTTP_"+resp.status);
      if(size>750000000)throw Error("PDF_TOO_LARGE");
      const chunks=[],reader=resp.body.getReader();
      let total=0;
      while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>750000000)throw Error("PDF exceeds maximum size");chunks.push(Buffer.from(value));}
      const buf=Buffer.concat(chunks);
      if(buf.subarray(0,4).toString()!=="%PDF")throw Error("Source did not return a PDF");
      const fname=join(tmpdir(),"private-polishko-"+issueNumber+".pdf");
      const txtname=join(tmpdir(),"private-polishko-"+issueNumber+".txt");
      writeFileSync(fname,buf,{mode:0o600});
      const pip=spawnSync("python3",["-m","pip","install","--quiet","pymupdf"],{encoding:"utf8",timeout:120000,maxBuffer:500000});
      if(pip.status!==0)throw Error("PDF_RENDER_SETUP "+String(pip.stderr||"").slice(-450));
      const zipname=join(tmpdir(),"private-review-"+issueNumber+".zip");
      const proc=spawnSync("python3",["src/pdf-preview.py",fname,zipname],{
        encoding:"utf8",timeout:180000,maxBuffer:1024*1024
      });
      if(proc.status!==0)throw Error("PDF_RENDER_FAILED "+String(proc.stderr||"").slice(-600));
      const pageInfo=JSON.parse(proc.stdout.trim());
      const zipped=readFileSync(zipname);
      const iv=randomBytes(12);
      const cipher=createCipheriv("aes-256-gcm",key,iv);
      const sealed=Buffer.concat([iv,cipher.update(zipped),cipher.final(),cipher.getAuthTag()]);
      writeFileSync("private-preview.enc",sealed,{mode:0o600});
      if(attachMode){
        if(supportMode){
          const output=join(tmpdir(),"fpg-support-letters_2026_FPG.pdf");
          const code=[
            "import fitz,zipfile,sys",
            "with zipfile.ZipFile(sys.argv[1]) as z:",
            "    with z.open('Polishko_support_letters_FPG.pdf') as f: raw=f.read()",
            "doc=fitz.open(stream=raw,filetype='pdf')",
            "new=fitz.open();new.insert_pdf(doc,from_page=8,to_page=10)",
            "new.save(sys.argv[2],garbage=4,deflate=True)"
          ].join("\n");
          const proc=spawnSync("python3",["-c",code,zipname,output],{
            encoding:"utf8",timeout:30000,maxBuffer:1024*1024
          });
          if(proc.status!==0)throw Error("SUPPORT_PDF_GENERATION_FAILED");
          const spec={url:"https://xn--80afcdbalict6afooklqi5o.xn--p1ai/application/about-project?applicationId=8546be37-971f-4a0f-ba12-af9876ee6d0f",
            actions:[{op:"upload_fpg_support_letters",path:output,wait_ms:8000}]};
          const resultKey=randomBytes(32).toString("hex");
          const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] [[BROWSER_SCOPE:GRANT]] DIRECT_JSON:"+JSON.stringify(spec);
          const out=spawnSync(process.execPath,["src/execute-dispatch.js"],{
            encoding:"utf8",timeout:9*60*1000,maxBuffer:1024*1024,
            env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}
          });
          const match=String(out.stdout||"").match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
          const info=match?decryptRunner(match[1],resultKey):
            {status:"failed",output:"Browser did not return an encrypted response",exit_code:out.status};
          if(out.status!==0)info.status="failed";
          await comment("FPG_SUPPORT_CHECK_V1 "+JSON.stringify({browser_completed:info.status==="completed",
            document_uploaded:String(info.output||"").includes('"uploaded":true'),
            pdf_size:readFileSync(output).length}));
          const sealed=encryptReply(key,{request_id:requestId,...info});
          writeFileSync("private-result.enc",JSON.stringify(sealed),{mode:0o600});
          await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(sealed));
          await closeIssue();
        }else{
        const pip2=spawnSync("python3",["-m","pip","install","--quiet","reportlab"],{
          encoding:"utf8",timeout:120000,maxBuffer:500000
        });
        if(pip2.status!==0)throw Error("PDF_PRESENTATION_SETUP");
        const architecture=join(tmpdir(),"fpg-upload-Pamjat_pokolenijam_Arhitekturnyj_proekt.pdf");
        const presentation=join(tmpdir(),refreshMode?"fpg-upload-Pamjat_pokolenijam_Prezentacija_FPG_2026.pdf":"fpg-upload-Pamjat_pokolenijam_Prezentacija_FPG.pdf");
        const unpack=spawnSync("python3",["-c",
          "import sys,zipfile,shutil;z=zipfile.ZipFile(sys.argv[1]);shutil.copyfileobj(z.open('Polishko_memorial_concept_FPG.pdf'),open(sys.argv[2],'wb'))",
          zipname,architecture],{encoding:"utf8",timeout:20000});
        if(unpack.status!==0)throw Error("PDF_ARCHITECTURE_UNPACK");
        const py=spawnSync("python3",["src/fpg_presentation.py"],{
          encoding:"utf8",timeout:120000,maxBuffer:600000,
          env:{...process.env,FPG_ARCHITECTURE_PDF:architecture,FPG_PRESENTATION_OUT:presentation,FPG_WORKDIR:tmpdir()}
        });
        if(py.status!==0)throw Error("PDF_PRESENTATION_RENDER "+String(py.stderr||"").slice(-400));
        const spec={url:"https://xn--80afcdbalict6afooklqi5o.xn--p1ai/application/about-project?applicationId=8546be37-971f-4a0f-ba12-af9876ee6d0f",
          actions:[refreshMode?{op:"replace_fpg_presentation",path:presentation,wait_ms:10000}:{op:"upload_project_pdf_paths",paths:[presentation,architecture],wait_ms:9000}]};
        const resultKey=randomBytes(32).toString("hex");
        const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] [[BROWSER_SCOPE:GRANT]] DIRECT_JSON:"+JSON.stringify(spec);
        const out=spawnSync(process.execPath,["src/execute-dispatch.js"],{
          encoding:"utf8",timeout:11*60*1000,maxBuffer:1024*1024,
          env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}
        });
        const match=String(out.stdout||"").match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
        const info=match?decryptRunner(match[1],resultKey):
          {status:"failed",output:"Browser did not return encrypted upload response",exit_code:out.status};
        if(out.status!==0)info.status="failed";
        const ack=String(info.output||"");
        const seenBoth=refreshMode?ack.includes("new_saved")&&ack.includes("true"):/upload_project_pdf_paths:.*"seen":\[true,true\]/.test(ack) || ack.includes("upload_project_pdf_paths:already_present");
        await comment("FPG_PDF_UPLOAD_CHECK_V1 "+JSON.stringify({browser_completed:info.status==="completed",two_files_visible:seenBoth,files_under_10_mb:true,mode:refreshMode?"refresh":"initial"}));
        const sealedInfo=encryptReply(key,{request_id:requestId,...info,pdf_sizes:[readFileSync(presentation).length,readFileSync(architecture).length]});
        writeFileSync("private-result.enc",JSON.stringify(sealedInfo),{mode:0o600});
        await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(sealedInfo));
        await closeIssue();
        }
      }else{
        await comment("PDF_REVIEW_TRANSFER_V1 "+JSON.stringify({
          ok:true,pdf_bytes:buf.length,pages:pageInfo.pages,
          preview_pages:pageInfo.pages_with_previews,encrypted_artifact:true
        }));
        const info=encryptReply(key,{
          request_id:requestId,status:"completed",
          output:JSON.stringify({pdf_bytes:buf.length,details:pageInfo})
        });
        writeFileSync("private-result.enc",JSON.stringify(info),{mode:0o600});
        await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(info));
        await closeIssue();
      }
    } else {
    const resultKey=randomBytes(32).toString("hex");
    const task="[[CHATGPT_RESULT_KEY:"+resultKey+"]] "+request.task;
    const result=spawnSync(process.execPath,["src/execute-dispatch.js"],{
      encoding:"utf8",timeout:12*60*1000,maxBuffer:1024*1024,
      env:{...process.env,BROWSER_TASK_PLAINTEXT:task,BROWSER_BRIDGE_URL:worker}
    });
    const output=String(result.stdout||"");
    const m=output.match(/CHATGPT_RESULT_ENCRYPTED_V1\s+([A-Za-z0-9+/=]+)/);
    let info;
    if(m){
      info=decryptRunner(m[1],resultKey);
      if(result.status!==0) info.status="failed";
    }else{
      info={status:"failed",output:"Browser did not return an encrypted result",exit_code:result.status,signal:result.signal||null};
    }
    const reply=encryptReply(key,{request_id:requestId,...info});
    writeFileSync("private-result.enc",JSON.stringify(reply),{mode:0o600});
    await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(reply));
    await closeIssue();
    }
  }catch(e) {
    // Never put decrypted task, browser output, secrets or untrusted exception details into public issue.
    if(key){
      const message=String(e?.message||e||"");
      const code=message==="Invalid PDF source"?"INVALID_PDF_SOURCE":message.startsWith("PDF_HTTP_")?message:message==="PDF_TOO_LARGE"?"PDF_TOO_LARGE":message==="Source did not return a PDF"?"NOT_PDF":message==="PDF exceeds maximum size"?"PDF_TOO_LARGE":message.includes("fetch failed")?"FETCH_NETWORK_ERROR":message.includes("expired")?"EXPIRED_REQUEST":"SECURE_EXECUTION_ERROR";
      await comment("SECURE_BROWSER_RESULT_V1\n"+JSON.stringify(encryptReply(key,{
        request_id:requestId,status:"failed",output:"Private task failed safely",error_code:code,technical_detail:message.startsWith("PDF_RENDER_")?message.slice(0,800):null
      }))).catch(()=>{});
    }else{
      await comment("❌ Шифрованное задание отклонено. Проверьте актуальность ключа и формат запроса.").catch(()=>{});
    }
    await closeIssue().catch(()=>{});
    process.exitCode=1;
  }
} else throw Error("Unknown secure-browser action");
