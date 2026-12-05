// Isolated integration tests: real SQLite, actual Worker request handlers,
// simulated Stripe and email. Never use network or production data.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const src=await readFile(new URL("../dist/server/index.js",import.meta.url),"utf8");
const makeWorker=new Function("fetch",src.replace("export default {","const testedWorker = {")+"\nreturn {worker:testedWorker, runPaymentAutomation, runFanNotices, runGrowthWeekly, decideCampaign, findCampaign, publicData, reservationTimeRemaining, reservationPeriodPercent, reservationMilestone, paymentGuideWindowOpen, automateGuidesAndReminders, issueStripeGuide};");
const origin="https://touchcd-crowdfunding.com";
const secret="fixture-only-signing-secret-not-a-real-key";
const tests=[];
function check(label,condition){assert.ok(condition,label);tests.push(label);}
function localDB(){
  const sql=new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON");
  function prepare(query,args=[]){
    return {
      bind(...values){return prepare(query,values);},
      async first(){return sql.prepare(query).get(...args)??null;},
      async all(){return {results:sql.prepare(query).all(...args)};},
      async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};},
      batchRun(){return /^\s*(SELECT|PRAGMA)\b/i.test(query)?{results:sql.prepare(query).all(...args)}:{meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}
    };
  }
  return {sql,prepare,async batch(statements){sql.exec("BEGIN");try{const result=statements.map(s=>s.batchRun());sql.exec("COMMIT");return result;}catch(e){sql.exec("ROLLBACK");throw e;}}};
}
function simulateStripe(){
  const sessions=new Map(), refunds=new Map(), intents=new Map(), charges=new Map(), customers=new Map();
  let serial=0, refundCalls=0;
  const fakeFetch=async(url,opts={})=>{
    const u=new URL(url);assert.equal(u.origin,"https://api.stripe.com","all external requests must be mocked");
    assert.equal(opts.headers.Authorization,"Bearer fixture-only-api-key");
    const path=u.pathname.slice(4),p=new URLSearchParams(opts.body);
    let out;
    if(path==="customers"&&opts.method==="POST"){
      const key=opts.headers["Idempotency-Key"];assert.ok(key.startsWith("touchcd-customer-"));assert.ok(p.get("email"));assert.ok(p.get("metadata[touchcd_reservation]"));
      if(!customers.has(key))customers.set(key,{id:"cus_fixture_"+(++serial),email:p.get("email")});
      out=customers.get(key);
    }else if(path==="checkout/sessions"&&opts.method==="POST"){
      assert.ok([...customers.values()].some(c=>c.id===p.get("customer")),"Checkout must use an explicit Stripe Customer for bank transfer");
      assert.equal(p.has("customer_email"),false);assert.equal(p.get("excluded_payment_method_types[0]"),"konbini");
      const id="cs_fixture_"+(++serial);
      const amount=Number(p.get("line_items[0][price_data][unit_amount]"))*Number(p.get("line_items[0][quantity]"))+Number(p.get("line_items[1][price_data][unit_amount]")||0);
      out={id,livemode:true,mode:"payment",currency:"jpy",amount_total:amount,status:"open",payment_status:"unpaid",client_reference_id:p.get("client_reference_id"),metadata:{reservation_id:p.get("metadata[reservation_id]"),generation:p.get("metadata[generation]")},payment_intent:null,customer:p.get("customer"),url:"https://checkout.stripe.com/c/pay/"+id};
      sessions.set(id,out);
    }else if(path.startsWith("checkout/sessions/"))out=sessions.get(path.split("/").at(-1));
    else if(path.startsWith("payment_intents/"))out=intents.get(path.split("/").at(-1));
    else if(path.startsWith("charges/"))out=charges.get(path.split("/").at(-1));
    else if(path==="refunds"&&opts.method==="POST"){
      const pi=p.get("payment_intent"),amount=Number(p.get("amount"));assert.equal(amount,intents.get(pi).amount_received);
      assert.equal(refunds.has(pi),false,"duplicate refund call");
      refundCalls++;out={id:"re_fixture_"+refundCalls,payment_intent:pi,amount,status:"succeeded",currency:"jpy"};refunds.set(pi,out);
    }else if(path==="refunds"){const f=refunds.get(u.searchParams.get("payment_intent"));out={data:f?[f]:[],has_more:false};}
    if(!out)throw Error("unexpected simulated Stripe request: "+path);
    return Response.json(out);
  };
  function bankPending(session){
    const s=sessions.get(session),id="pi_fixture_"+session;
    Object.assign(s,{status:"complete",payment_status:"unpaid",payment_intent:id});
    intents.set(id,{id,livemode:true,status:"requires_action",currency:"jpy",amount:s.amount_total,amount_received:0,next_action:{type:"display_bank_transfer_instructions",display_bank_transfer_instructions:{hosted_instructions_url:"https://payments.stripe.com/bank_transfers/fixture"}}});
    return s;
  }
  function pay(session){
    const s=sessions.get(session),id="pi_fixture_"+session,charge="ch_fixture_"+session;
    Object.assign(s,{status:"complete",payment_status:"paid",payment_intent:id});
    intents.set(id,{id,livemode:true,status:"succeeded",currency:"jpy",amount:s.amount_total,amount_received:s.amount_total,latest_charge:charge});
    charges.set(charge,{id:charge,livemode:true,disputed:false,payment_intent:id,currency:"jpy",amount:s.amount_total,amount_refunded:0});
    return s;
  }
  return {fakeFetch,sessions,pay,bankPending,refunds,get refundCalls(){return refundCalls;}};
}
async function flow(success){
  const db=localDB(),stripe=simulateStripe(),mail=[];
  const {worker,runPaymentAutomation}=makeWorker(stripe.fakeFetch);
  const env={DB:db,SHOW_DEMO_CAMPAIGNS:"0",RESERVATIONS_OPEN:"1",MAIL_PROVIDER:"cloudflare",MAIL_FROM:"fixture@example.test",EMAIL_VERIFICATION_SECRET:secret,STRIPE_SECRET_KEY:"fixture-only-api-key",STRIPE_WEBHOOK_SECRET:secret,STRIPE_PAYMENTS_ENABLED:"1",ADMIN_EMAIL:"admin@example.test",EMAIL:{async send(msg){mail.push(msg);}}};
  const q="?artist=fixture&project=fixture";
  const run=(path,body,headers={})=>worker.fetch(new Request(origin+path,{method:body===undefined?"GET":"POST",headers:{Origin:origin,"Content-Type":"application/json",...headers},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
  const call=async(path,body,status)=>{const r=await run(path,body);const result=await r.json();assert.equal(r.status,status,path+": "+JSON.stringify(result));return result;};
  const tag=success?"成立":"不成立";
  try{
    await run("/api/campaign"+q);
    const future=new Date(Date.now()+86400_000).toISOString(),deadline=new Date(Date.now()+3*86400_000).toISOString();
    db.sql.prepare("INSERT INTO artists(slug,name) VALUES(?,?)").run("fixture","Fixture artist");
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open,shipping_fee,pickup,shipping_note) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("fixture","fixture","fixture","Fixture",3000,future,"listed",1,500,"Fixture pickup","Fixture delivery");
    db.sql.prepare("INSERT INTO campaign_settings(campaign_id,reservation_goal,paid_goal,capacity) VALUES(?,?,?,?)").run("fixture",2,2,10);
    db.sql.prepare("INSERT INTO project_payment_settings(campaign_id,deadline) VALUES(?,?)").run("fixture",deadline);
    db.sql.prepare("INSERT INTO automation_campaigns(campaign_id,enabled,refunds_enabled) VALUES(?,1,1)").run("fixture");
    const codeFromMail=()=>mail.at(-1).text.match(/認証コード：(\d{6})/)[1];
    async function reserve(email,shipping){
      const verify=await call("/api/verify-email"+q,{email},200),code=codeFromMail();
      const form={name:"Fixture",email,quantity:1,verificationId:verify.verificationId,code,consent:true,price:3000,fulfillment:shipping?"shipping":"pickup",...(shipping?{shippingFee:500,postalCode:"1234567",shippingAddress:"Fixture address"}:{})};
      const wrong=code==="000000"?"111111":"000000";
      await call("/api/reservations"+q,{...form,code:wrong},422);
      const reservation=await call("/api/reservations"+q,form,201);
      check(tag+" 正しい認証コードで予約・確認メール",reservation.confirmationSent===true);
      await call("/api/reservations"+q,form,422);
      return reservation.id;
    }
    if(success){
      for(const path of ["/","/about","/guide","/for-artists","/artists/fixture","/artists/fixture/fixture","/works/izumi-wada","/works/izumi-wada/artist","/works/izumi-wada/making","/works/izumi-wada/product","/works/izumi-wada/experience","/works/izumi-wada/payment","/works/izumi-wada/delivery","/works/izumi-wada/live","/works/izumi-wada/faq","/consultation","/tokushoho","/manage","/site.css","/app.js"]){const r=await run(path);check("公開ページ "+path,r.status===200);}
      const oldReserve=await run("/works/izumi-wada/reserve");
      check("Izumi old reservation URL goes to single booking panel",oldReserve.status===302&&new URL(oldReserve.headers.get("Location")).hash==="#izumi-order");
      const root=await (await run("/")).text(),about=await (await run("/about")).text(),guide=await (await run("/guide")).text(),artist=await (await run("/for-artists")).text();
      check("トップは作品一覧を優先・長い説明なし",root.includes('id="releases"')&&!root.includes('id="guide"')&&!root.includes('id="about-touchcd"'));
      check("4ページ共通メニューと現在地",[root,about,guide,artist].every(html=>(html.match(/class="fan-main-nav-number"/g)||[]).length===4&&(html.match(/aria-current="page"/g)||[]).length===1));
      check("商品紹介・予約案内・アーティスト案内の独立",about.includes('id="product-examples"')&&about.includes('id="music-example"')&&guide.includes('id="guide"')&&artist.includes('id="artist-consultation"')&&!guide.includes('id="artist-consultation"'));
      check("存在しないページは404",(await run("/not-a-real-page")).status===404);
      check("未認証の管理情報は401",(await run("/api/manage/settings?id=fixture")).status===401);
      check("異なるOriginからの予約は403",(await run("/api/verify-email"+q,{email:"fixture@example.test"},{Origin:"https://invalid.example.test"})).status===403);
      const admin=await call("/api/admin-login/request",{},200);
      const adminCode=mail.at(-1).text.match(/管理者ログインコード：(\d{8})/)[1];
      await call("/api/admin-login/verify",{id:admin.id,code:adminCode==="00000000"?"11111111":"00000000"},401);
      const auth=await run("/api/admin-login/verify",{id:admin.id,code:adminCode,remember:true});
      const cookie=auth.headers.get("Set-Cookie")||"",authBody=await auth.json();
      check("30日ログイン保持・安全なCookie",auth.status===200&&authBody.authenticated===true&&!authBody.token&&cookie.includes("HttpOnly")&&cookie.includes("Secure")&&cookie.includes("SameSite=Strict")&&cookie.includes("Max-Age=2592000")&&cookie.includes("Path=/api/"));
      const headers={Cookie:cookie.split(";")[0]};
      check("管理者メール認証・管理情報の閲覧",(await run("/api/manage/settings?id=fixture",undefined,headers)).status===200);
      check("別リクエストでも認証を保持",(await run("/api/manage/settings?id=fixture",undefined,headers)).status===200);
      await call("/api/admin-login/verify",{id:admin.id,code:adminCode},401);
      check("他サイトからログアウトを拒否",(await run("/api/admin-login/logout",{}, {...headers,Origin:"https://invalid.example.test"})).status===403);
      const logout=await run("/api/admin-login/logout",{},headers);
      check("ログアウト後は管理情報を取得不可",logout.status===200&&logout.headers.get("Set-Cookie").includes("Max-Age=0")&&(await run("/api/manage/settings?id=fixture",undefined,headers)).status===401);
      const admin2=await call("/api/admin-login/request",{},200);
      const code2=mail.at(-1).text.match(/管理者ログインコード：(\d{8})/)[1];
      const short=await run("/api/admin-login/verify",{id:admin2.id,code:code2,remember:false});
      const shortCookie=short.headers.get("Set-Cookie")||"";
      check("共用端末は短期セッション",short.status===200&&!shortCookie.includes("Max-Age")&&(await short.json()).expiresAt-Date.now()<=7200000);
      await db.prepare("UPDATE admin_sessions SET expires_at=0").run();
      check("期限切れCookieでは管理情報取得不可",(await run("/api/manage/settings?id=fixture",undefined,{Cookie:shortCookie.split(";")[0]})).status===401);
      const e="cancel-fixture@example.test";
      await reserve(e,false);
      const cancel=await call("/api/cancel-code"+q,{email:e},200),cc=codeFromMail();
      await call("/api/cancel-reservation"+q,{email:e,verificationId:cancel.verificationId,code:cc==="000000"?"111111":"000000"},422);
      const canceled=await call("/api/cancel-reservation"+q,{email:e,verificationId:cancel.verificationId,code:cc},200);
      check("無料キャンセル後の個数・確認メール",canceled.cancelled&&canceled.confirmationSent&&db.sql.prepare("SELECT COUNT(*) AS n FROM reservations").get().n===0);
      await call("/api/cancel-reservation"+q,{email:e,verificationId:cancel.verificationId,code:cc},422);
      await reserve(e,false);
      const again=await call("/api/cancel-code"+q,{email:e},200),againCode=codeFromMail();
      await call("/api/cancel-reservation"+q,{email:e,verificationId:again.verificationId,code:againCode},200);
      check("キャンセル後に同じメールで再予約可能",db.sql.prepare("SELECT COUNT(*) AS n FROM reservations").get().n===0);
      const ex=await call("/api/verify-email"+q,{email:"expired@example.test"},200),exCode=codeFromMail();
      db.sql.prepare("UPDATE email_verifications SET expires_at=0 WHERE id=?").run(ex.verificationId);
      await call("/api/reservations"+q,{name:"Fixture",email:"expired@example.test",quantity:1,verificationId:ex.verificationId,code:exCode,consent:true,price:3000,fulfillment:"pickup"},422);
      check("期限切れ認証コードでは予約できない",db.sql.prepare("SELECT COUNT(*) AS n FROM reservations").get().n===0);
      await call("/api/consultation",{artist:"Fixture",email:"consultation@example.test",summary:"Fixture inquiry",consent:true,website:""},201);
      check("無料相談フォームのメール送信",mail.at(-1).subject.includes("無料企画相談"));
    }
    const id1=await reserve("one@example.test",false);
    await runPaymentAutomation(env);
    check(tag+" 目標未達時は決済案内なし",db.sql.prepare("SELECT count(*) AS n FROM stripe_orders").get().n===0);
    const id2=await reserve("two@example.test",true);
    await runPaymentAutomation(env);
    const orders=db.sql.prepare("SELECT * FROM stripe_orders ORDER BY reservation_id").all();
    check(tag+" 目標達成時は自動で決済案内2件",orders.length===2&&orders.every(o=>o.guide_sent_at));
    const guideCount=mail.filter(m=>m.subject.includes("お支払いのご案内")).length;
    await runPaymentAutomation(env);
    check(tag+" 案内の重複送信防止",guideCount===2&&mail.filter(m=>m.subject.includes("お支払いのご案内")).length===2);
    const afterGuide=await call("/api/cancel-code"+q,{email:"one@example.test"},200),afterCode=codeFromMail();
    await call("/api/cancel-reservation"+q,{email:"one@example.test",verificationId:afterGuide.verificationId,code:afterCode},409);
    check(tag+" 決済案内後の自己キャンセル防止",db.sql.prepare("SELECT COUNT(*) AS n FROM reservations WHERE id=?").get(id1).n===1);
    const lookup=await call("/api/lookup-code"+q,{email:"two@example.test"},200),lookupCode=codeFromMail();
    const body={email:"two@example.test",verificationId:lookup.verificationId,code:lookupCode};
    const result=await call("/api/lookup-reservations"+q,body,200);
    check(tag+" メール認証後に本人の3500円決済リンク",result.reservations.length===1&&result.reservations[0].total===3500&&result.reservations[0].paymentPath);
    await call("/api/lookup-reservations"+q,body,422);
    const links=[id1,id2].map(id=>orders.find(o=>o.reservation_id===id));
    for(const o of links){const res=await run("/payment/"+o.token,{});check(tag+" Checkoutへ安全なリダイレクト",res.status===303&&res.headers.get("Location").startsWith("https://checkout.stripe.com/"));}
    const updated=[id1,id2].map(id=>db.sql.prepare("SELECT * FROM stripe_orders WHERE reservation_id=?").get(id));
    check(tag+" 商品代と送料が正確",stripe.sessions.get(updated[0].session_id).amount_total===3000&&stripe.sessions.get(updated[1].session_id).amount_total===3500);
    async function event(s,valid=true,type="checkout.session.completed"){
      const raw=JSON.stringify({type,data:{object:s}}),ts=String(Math.floor(Date.now()/1000)),enc=new TextEncoder();
      const key=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
      const sig=Buffer.from(await crypto.subtle.sign("HMAC",key,enc.encode(ts+"."+raw))).toString("hex");
      return worker.fetch(new Request(origin+"/api/stripe/webhook",{method:"POST",headers:{"Stripe-Signature":"t="+ts+",v1="+(valid?sig:"0".repeat(64))},body:raw}),env);
    }
    const pending=stripe.bankPending(updated[0].session_id);
    check(tag+" 銀行振込未入金の通知で購入済みにしない",(await event(pending)).status===200&&db.sql.prepare("SELECT paid FROM reservations WHERE id=?").get(id1).paid===0);
    const reopen=await run("/payment/"+updated[0].token,{});
    check(tag+" 振込待ちの専用口座案内を再表示",reopen.status===200&&(await reopen.text()).includes("payments.stripe.com/bank_transfers/fixture"));
    check(tag+" 予約別にStripe顧客を分離",stripe.sessions.get(updated[0].session_id).customer!==stripe.sessions.get(updated[1].session_id).customer);
    const paid1=stripe.pay(updated[0].session_id);
    const invalid=await event(paid1,false);check(tag+" 偽署名の拒否",invalid.status===400&&db.sql.prepare("SELECT paid FROM reservations WHERE id=?").get(id1).paid===0);
    const wrongAmount=await event({...paid1,amount_total:2999});check(tag+" 金額不一致拒否",wrongAmount.status===409);
    const completed=await event(paid1,true,"checkout.session.async_payment_succeeded");check(tag+" 入金反映",completed.status===200&&db.sql.prepare("SELECT paid FROM reservations WHERE id=?").get(id1).paid===1);
    const receiptCount=mail.filter(m=>m.subject.includes("お支払い完了")).length;
    check(tag+" 受取番号1の完了メール",receiptCount===1&&mail.some(m=>m.text.includes("受取コード：1")));
    await event(paid1);
    check(tag+" 二重通知でメール・受取番号重複なし",mail.filter(m=>m.subject.includes("お支払い完了")).length===receiptCount&&db.sql.prepare("SELECT count(*) AS n FROM pickup_numbers").get().n===1);
    if(success){const paid2=stripe.pay(updated[1].session_id);assert.equal((await event(paid2)).status,200);check(tag+" 送料込みの決済完了メール",mail.some(m=>m.subject.includes("お支払い完了")&&m.text.includes("3,500")&&m.text.includes("自宅配送")));}
    await runPaymentAutomation(env);
    check(tag+" 支払期限前の製造判定・返金なし",db.sql.prepare("SELECT outcome FROM automation_campaigns").get().outcome===null&&stripe.refundCalls===0);
    // End the fixture's reservation/payment periods without changing the real clock.
    const past=new Date(Date.now()-4*3600_000).toISOString();
    db.sql.prepare("UPDATE projects SET deadline=? WHERE id='fixture'").run(new Date(Date.now()-5*3600_000).toISOString());
    db.sql.prepare("UPDATE project_payment_settings SET deadline=? WHERE campaign_id='fixture'").run(past);
    db.sql.prepare("UPDATE stripe_orders SET deadline=?").run(Math.floor(Date.now()/1000)-7200);
    if(!success){
      await runPaymentAutomation(env);
      check(tag+" 未確定決済がある間は判定しない",db.sql.prepare("SELECT outcome FROM automation_campaigns").get().outcome===null);
      stripe.sessions.get(updated[1].session_id).status="expired";
    }
    await runPaymentAutomation(env);
    const outcome=db.sql.prepare("SELECT outcome,outcome_paid,outcome_goal,last_error FROM automation_campaigns").get();
    check(tag+" 製造判定の結果",outcome.outcome===(success?"succeeded":"failed")&&outcome.outcome_paid===(success?2:1)&&outcome.outcome_goal===2&&!outcome.last_error);
    check(tag+" 最終判定後の受付終了",db.sql.prepare("SELECT reservation_open FROM projects").get().reservation_open===0);
    check(tag+" 成立時は返金せず、不成立時のみ全額返金",stripe.refundCalls===(success?0:1)&&(!success?db.sql.prepare("SELECT status,amount FROM automation_refunds").get().status==="succeeded"&&db.sql.prepare("SELECT amount FROM automation_refunds").get().amount===3000:true));
    check(tag+" 購入者への結果通知",mail.some(m=>m.subject.includes(success?"製造成立":"返金完了")));
    if(!success)check(tag+" 返金後の入金フラグ解除",db.sql.prepare("SELECT paid FROM reservations WHERE id=?").get(id1).paid===0);
    await runPaymentAutomation(env);
    check(tag+" 再実行しても二重返金なし",stripe.refundCalls===(success?0:1));
  } finally {db.sql.close();}
}
await flow(true);
await flow(false);

async function fanFlow(){
  const db=localDB(),mail=[],{worker,runFanNotices}=makeWorker(async()=>{throw Error("No external network");});
  const env={DB:db,SHOW_DEMO_CAMPAIGNS:"0",RESERVATIONS_OPEN:"1",MAIL_PROVIDER:"cloudflare",MAIL_FROM:"fixture@example.test",EMAIL_VERIFICATION_SECRET:secret,ADMIN_TOKEN:"fixture-admin-token-not-a-production-key",EMAIL:{async send(m){mail.push(m);}}};
  const q="?artist=fixture&project=fixture",admin="Bearer "+env.ADMIN_TOKEN;
  const run=async(path,body,method,auth=false,extra={})=>worker.fetch(new Request(origin+path,{method:method||(body===undefined?"GET":"POST"),headers:{Origin:origin,"Content-Type":"application/json",...(auth?{Authorization:admin}:{}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)})}),env);
  const call=async(path,body,status=200,method,auth=false)=>{const r=await run(path,body,method,auth);const out=await r.json();assert.equal(r.status,status,path+": "+JSON.stringify(out));return out;};
  const fan=(b,s=200)=>call("/api/fans"+q,b,s);
  const manage=(b,s=200)=>call("/api/manage/fans?id=fixture",b,s,b?"PUT":"GET",true);
  const otp=()=>mail.at(-1).text.match(/認証コード：(\d{6})/)[1];
  async function verify(purpose,email,extra={}){
    const {id}=await fan({action:"code",purpose,email,consent:true});const code=otp();
    return {action:"confirm",purpose,email,id,code,consent:true,...extra};
  }
  try{
    await run("/api/campaign"+q);
    const future=new Date(Date.now()+25*3600000).toISOString();
    db.sql.prepare("INSERT INTO artists(slug,name) VALUES('fixture','Fixture artist')").run();
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open) VALUES('fixture','fixture','fixture','Fixture',3000,?,'listed',1)").run(future);
    db.sql.prepare("INSERT INTO project_launches(campaign_id,started_at) VALUES (?,?)").run("fixture",new Date(Date.now()-86400000).toISOString());
    const page=await run("/artists/fixture/fixture");const html=await page.text();check("新規作品共通テンプレートと作品別データ",page.status===200&&html.includes("Fixture artist")&&html.includes("事前支払い・会場受取")&&html.includes("data-track-funnel")&&html.includes("reservation-feedback")&&html.includes("izumi-period-progress")&&!html.includes("和田いづみ")&&!html.includes("2月24日"));
    const first=await fan(undefined);check("ファン機能の初期公開は空",!first.audio&&!first.poll&&first.posts.length===0&&first.messages.length===0);
    check("ファン管理の未認証アクセス拒否",(await run("/api/manage/fans?id=fixture")).status===401);
    check("ファン機能の他Origin拒否",(await run("/api/fans"+q,{action:"visit"},undefined,false,{Origin:"https://other.example"})).status===403);
    const visit={action:"visit",visitor:crypto.randomUUID(),source:"line",medium:"referral"};
    await fan(visit);await fan(visit);
    const funnel={action:"funnel",visitor:visit.visitor,event:"page_view"};await fan(funnel);await fan(funnel);await fan({...funnel,event:"reserve_open"});await fan({...funnel,event:"reason_price"});await fan({...funnel,event:"reason_contents"});await fan({...funnel,event:"invalid_email"});await fan({...funnel,event:"unapproved_event"},400);
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open) VALUES('fixture-other','fixture','other','Other',4500,?,'listed',1)").run(future);
    const other=await run("/artists/fixture/other");const otherHtml=await other.text();check("複数作品の価格と識別子を分離",other.status===200&&otherHtml.includes("¥4,500")&&otherHtml.includes('data-project="other"')&&!otherHtml.includes("¥3,000"));
    const otherStats=await call("/api/manage/fans?id=fixture-other",undefined,200,"GET",true);check("作品別離脱データの混入防止",otherStats.funnel.length===0);
    const {verificationId}=await call("/api/verify-email"+q,{email:"buyer@example.test"});
    const reservation=await call("/api/reservations"+q,{name:"Fixture",email:"buyer@example.test",quantity:2,verificationId,code:otp(),price:3000,consent:true,fulfillment:"pickup",attribution:{source:"line",medium:"referral",visitor:visit.visitor}},201);
    let m=await manage(undefined);
    check("流入元の重複訪問除外と予約個数",m.visits[0].visits===1&&m.reserved[0].source==="line"&&m.reserved[0].reservations===1&&m.reserved[0].quantity===2);
    const events=Object.fromEntries(m.funnel.map(x=>[x.event,x.sessions]));check("予約ファネル重複除外・完了記録・理由一択",events.page_view===1&&events.reserve_open===1&&events.reserve_complete===1&&events.reason_price===1&&!events.reason_contents&&events.invalid_email===1);
    const msg={action:"message",reservationId:reservation.id,token:reservation.fanToken,nickname:"Fixture fan",message:"応援しています",consent:true};
    await fan({...msg,token:"bad"},403);await fan(msg);
    check("未承認応援コメントは非公開",(await fan(undefined)).messages.length===0&&(await manage(undefined)).messages[0].status==="pending");
    await manage({action:"moderate",id:reservation.id,status:"approved"});
    const pub=await fan(undefined);
    check("承認した応援コメントのみ公開・個人情報なし",pub.messages.length===1&&!JSON.stringify(pub).includes("buyer@example.test")&&!JSON.stringify(pub).includes(reservation.id));
    await fan(msg,409);
    await manage({action:"moderate",id:reservation.id,status:"rejected"});
    check("コメント非公開化",(await fan(undefined)).messages.length===0);
    await manage({action:"post",title:"Fixture update",body:"draft",published:false});
    m=await manage(undefined);
    check("活動報告の下書きは非公開",(await fan(undefined)).posts.length===0);
    await manage({action:"post",id:m.posts[0].id,title:"Fixture update",body:"published",published:true});
    check("活動報告の編集・公開",(await fan(undefined)).posts[0].body==="published");
    await manage({action:"deletePost",id:m.posts[0].id});
    check("活動報告の削除",(await fan(undefined)).posts.length===0);
    await manage({action:"audio",title:"Fixture audio",url:"https://audio.example.test/song.mp3",approved:true},400);
    await manage({action:"audio",title:"Fixture audio",url:"https://audio.example.test/song.mp3",approved:false});
    check("未承認音源はURLも公開しない",!(await fan(undefined)).audio);
    await manage({action:"audio",title:"Fixture audio",url:"javascript:alert(1)",approved:true,rightsConfirmed:true},400);
    await manage({action:"audio",title:"Fixture audio",url:"https://audio.example.test/song.mp3",approved:true,rightsConfirmed:true});
    check("承認済み音源の公開",(await fan(undefined)).audio.title==="Fixture audio");
    const encoded=btoa("ID3"+"x".repeat(200));
    await manage({action:"audioUpload",title:"Uploaded",base64:encoded,approved:true},400);
    await manage({action:"audioUpload",title:"Uploaded",base64:btoa("not audio"),approved:true,rightsConfirmed:true},400);
    await manage({action:"audioUpload",title:"Uploaded",base64:encoded,approved:true,rightsConfirmed:true});
    const audio=(await fan(undefined)).audio;
    check("MP3直接登録と公開URL",audio.title==="Uploaded"&&audio.url.endsWith("/fan-audio/fixture.mp3"));
    const streamed=await run("/fan-audio/fixture.mp3",undefined,"GET",false,{Range:"bytes=0-2"});
    check("MP3範囲再生",streamed.status===206&&streamed.headers.get("Content-Type")==="audio/mpeg"&&await streamed.text()==="ID3");
    await manage({action:"audio",title:audio.title,url:audio.url,approved:false});
    check("非公開にしたMP3は直接URLでも取得不可",(await run("/fan-audio/fixture.mp3")).status===404);

    await manage({action:"poll",question:"Which?",options:["A","B"],open:false});
    check("アンケート下書き非公開",!(await fan(undefined)).poll);
    await manage({action:"poll",question:"Which?",options:["A","B"],open:true});
    const poll=(await fan(undefined)).poll;
    const vote=await verify("vote","voter@example.test",{pollId:poll.id,choice:1});
    await fan({...vote,code:vote.code==="000000"?"111111":"000000"},422);
    await fan(vote);await fan(vote,422);
    const duplicate=await verify("vote","voter@example.test",{pollId:poll.id,choice:0});await fan(duplicate,409);
    check("メール認証・一人一票・投票集計",(await manage(undefined)).votes[0].count===1&&(await manage(undefined)).votes[0].choice===1);
    await fan({action:"code",purpose:"favorite",email:"favorite@example.test",consent:false},400);
    await fan(await verify("favorite","favorite@example.test"));
    await fan(await verify("favorite","buyer@example.test"));
    await fan(await verify("follow","follower@example.test"));
    await runFanNotices(env);await runFanNotices(env);
    const notices=mail.filter(m=>m.subject.includes("予約締切"));
    check("48時間前通知・既予約者の除外・重複送信防止",notices.length===1&&notices[0].to==="favorite@example.test");
    const stop=notices[0].text.match(/https:\/\/touchcd-crowdfunding\.com\/fan-unsubscribe\?[^\s]+/)[0];
    const stopPath=stop.slice(origin.length);
    check("配信停止リンクのGETは確認のみ",(await run(stopPath)).status===200&&db.sql.prepare("SELECT active FROM fan_subscriptions WHERE email='favorite@example.test'").get().active===1);
    check("配信停止POST",(await run(stopPath,{})).status===200&&db.sql.prepare("SELECT active FROM fan_subscriptions WHERE email='favorite@example.test'").get().active===0);
    db.sql.prepare("UPDATE projects SET deadline=? WHERE id='fixture'").run(new Date(Date.now()+7*3600000).toISOString());
    await runFanNotices(env);
    check("停止した通知は再送しない",mail.filter(m=>m.subject.includes("予約締切")).length===1);
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open) VALUES('next','fixture','next','Next',3000,?,'draft',1)").run(future);
    await runFanNotices(env);
    check("下書き作品の新作通知なし",mail.filter(m=>m.subject.includes("新しい作品")).length===0);
    db.sql.prepare("UPDATE projects SET visibility='listed' WHERE id='next'").run();
    await runFanNotices(env);await runFanNotices(env);
    check("フォロー後の新作通知・既存作品除外・重複防止",mail.filter(m=>m.subject.includes("新しい作品")).length===1&&mail.find(m=>m.subject.includes("新しい作品")).to==="follower@example.test");
  } finally {db.sql.close();}
}
await fanFlow();
for(const name of ["app.js","manage.js"]){
  const code=await readFile(new URL("../public/"+name,import.meta.url),"utf8");
  new Function(code);check("ブラウザ用JavaScript構文 "+name,true);
}




async function growthFlow(){
  const db=localDB(),mail=[],{worker,runGrowthWeekly}=makeWorker(async()=>{throw Error("No network");});
  const env={DB:db,SHOW_DEMO_CAMPAIGNS:"0",RESERVATIONS_OPEN:"1",MAIL_PROVIDER:"cloudflare",MAIL_FROM:"fixture@example.test",EMAIL_VERIFICATION_SECRET:secret,ADMIN_TOKEN:"fixture-admin-token-not-a-production-key",EMAIL:{async send(m){mail.push(m);}}};
  const q="?artist=fixture&project=fixture",path="/api/growth"+q;
  const run=(p,b,cookie="",method,headers={})=>worker.fetch(new Request(origin+p,{method:method||(b===undefined?"GET":"POST"),headers:{Origin:origin,"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{}),...headers},...(b===undefined?{}:{body:JSON.stringify(b)})}),env);
  async function call(p,b,status=200,cookie="",method,headers){const r=await run(p,b,cookie,method,headers);const v=await r.json();assert.equal(r.status,status,p+": "+JSON.stringify(v));return {v,cookie:r.headers.get("Set-Cookie")?.split(";")[0]};}
  async function join(email,ref="",weekly=false,mode="join"){
    const {v}=await call(path,{action:"code",mode,email,consent:true});
    const code=mail.at(-1).text.match(/認証コード：(\d{6})/)[1];
    const b={action:"confirm",mode,email,id:v.id,code,ref,weekly,consent:true};
    await call(path,{...b,code:code==="000000"?"111111":"000000"},422);
    const confirmed=await call(path,b);await call(path,b,422);return confirmed;
  }
  try{
    await run("/api/campaign"+q);
    db.sql.prepare("INSERT INTO artists(slug,name) VALUES('fixture','Fixture artist')").run();
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open) VALUES('fixture','fixture','fixture','Fixture',3000,?,'listed',1)").run(new Date(Date.now()+30*86400000).toISOString());
    check("growth anonymous private profile denied",(await run(path)).status===401);
    const a=await join("a@example.test","",true),b=await join("b@example.test",a.v.id);
    check("growth zero purchase obligations",db.sql.prepare("SELECT COUNT(*) AS n FROM reservations").get().n===0);
    check("growth distinct membership",a.v.id!==b.v.id&&db.sql.prepare("SELECT COUNT(*) AS n FROM growth_members").get().n===2);
    await call("/api/fans"+q,{action:"visit",visitor:crypto.randomUUID(),source:"fan-"+a.v.id,medium:"referral"});
    const mine=await call(path,undefined,200,a.cookie);
    check("growth verified referral counts",mine.v.stats.fans===1&&mine.v.stats.visits===1&&mine.v.stats.units===0);
    const duplicate=await join("a@example.test",b.v.id,false);
    check("growth duplicate and self-attribution prevented",duplicate.v.id===a.v.id&&db.sql.prepare("SELECT referred_by FROM growth_members WHERE id=?").get(a.v.id).referred_by===null);
    const redirect=await run("/f/"+a.v.id);
    check("growth referral redirects to existing project",redirect.status===302&&new URL(redirect.headers.get("Location")).pathname==="/artists/fixture/fixture");
    const dest=new URL(redirect.headers.get("Location"));
    const target=dest.pathname+dest.search;
    let publicPage=await (await run(target)).text();
    check("growth embedded in existing project",publicPage.includes("growth-inline")&&publicPage.includes("id=\"growth-account\"")&&publicPage.includes("id=\"open-reserve\""));
    db.sql.prepare("INSERT INTO artists(slug,name) VALUES('izumi-wada','Fixture Izumi') ON CONFLICT DO NOTHING").run();
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open) VALUES('izumi-wada-jazz-date','izumi-wada','a-jazz-date-with-izumi','Fixture Izumi',3000,?,'listed',1) ON CONFLICT DO NOTHING").run(new Date(Date.now()+30*86400000).toISOString());
    const izumi=await (await run("/works/izumi-wada")).text();
    const order=["id=\"fan-community\"","id=\"izumi-story\"","id=\"izumi-product\"","class=\"izumi-landing-flow ","id=\"izumi-order\"","id=\"izumi-reservation-progress\"","予約のお手続き","id=\"fan-share\"","id=\"fan-account\"","id=\"izumi-directory\""].map(x=>izumi.indexOf(x));
    check("Izumi music-story-product-reservation-share order",order.every((n,i)=>n>=0&&(i===0||n>order[i-1])));
    check("Izumi unique booking and audio controls",(izumi.match(/id=\"open-reserve\"/g)||[]).length===1&&(izumi.match(/id=\"fan-community\"/g)||[]).length===1);
    check("Izumi deadline and percentage live status",(izumi.match(/id="izumi-countdown-value"/g)||[]).length===1&&izumi.includes('id="izumi-reservation-percent"')&&izumi.includes('id="izumi-reservation-deadline"'));
    const countdownFn=makeWorker(()=>{throw Error("unexpected fetch")}).reservationTimeRemaining;
    const end="2027-01-03T23:59:00+09:00",base=Date.parse(end);
    check("countdown day, final hour, final minute and expired",countdownFn(end,base-2*86400000-1).value==="3"&&countdownFn(end,base-3600000).unit==="時間"&&countdownFn(end,base-60000).unit==="分"&&countdownFn(end,base-1).value==="1分未満"&&countdownFn(end,base).value==="終了"&&countdownFn("bad",base).label==="締切未定");
    const payPolicy=makeWorker(()=>{throw Error("unexpected network")});
    const izumiCampaign=await payPolicy.findCampaign(env,{id:"izumi-wada-jazz-date"},true);
    const close=izumiCampaign.closesAt;
    check("Izumi payment guidance blocked before cutoff even when goal exceeded",!payPolicy.paymentGuideWindowOpen(izumiCampaign,close-1)&&payPolicy.paymentGuideWindowOpen(izumiCampaign,close));
    check("other campaigns keep existing guide timing",payPolicy.paymentGuideWindowOpen({id:"fixture",closesAt:close},close-1));
    check("Izumi unlimited goal label",izumi.includes("受付上限なし")&&izumi.includes("個は上限ではありません"));
    const periodFn=makeWorker(()=>{throw Error("unexpected fetch")}).reservationPeriodPercent;
    const launch="2026-11-28T00:00:00+09:00",begin=Date.parse(launch);
    check("Izumi elapsed progress bar visible",izumi.includes('id="izumi-period-progress"')&&izumi.includes('data-start="'+launch+'"')&&izumi.includes('id="izumi-period-percent"'));
    check("period progress start midpoint cutoff and invalid bounds",periodFn(launch,end,begin-1)===0&&periodFn(launch,end,begin+(base-begin)/2)===50&&periodFn(launch,end,base+1)===100&&periodFn(end,launch,begin)===null&&periodFn("invalid",end,base)===null);
    check("Izumi single reservation progress and no duplicated price panel",(izumi.match(/id=\"reservation-count\"/g)||[]).length===1&&!izumi.includes("class=\"izumi-reservation-price\""));
    check("growth public page hides email and private stats",!publicPage.includes("a@example.test")&&!publicPage.includes("この紹介から生まれた新しいファン"));
    check("growth unapproved audio hidden",!publicPage.includes("<audio"));
    await call(path,{action:"settings",weekly:true,publicStats:true},200,a.cookie);
    publicPage=await (await run(target)).text();
    check("growth opt-in aggregate social sharing",publicPage.includes("新しいファン：1人")&&!publicPage.includes("b@example.test"));
    const qr=await run("/f/"+a.v.id+"/card.svg");
    check("growth local QR card",(qr.headers.get("Content-Type")||"").includes("image/svg+xml")&&(await qr.text()).includes("<path"));
    const admin=await call("/api/manage/fans?id=fixture",undefined,200,"","GET",{Authorization:"Bearer "+env.ADMIN_TOKEN});
    check("growth artist analytics",admin.v.growth.members===2&&admin.v.growth.referred===1);
    const now=new Date();const day=(8-now.getUTCDay())%7||7;const monday=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()+day,9);
    await runGrowthWeekly(env,monday);await runGrowthWeekly(env,monday);
    check("growth weekly opt-in and once-only",mail.filter(m=>m.subject.includes("週間応援レポート")).length===1&&mail.find(m=>m.subject.includes("週間応援レポート")).to==="a@example.test");
    await call(path,{action:"logout"},200,a.cookie);
    check("growth logout invalidates session",(await run(path,undefined,a.cookie)).status===401);
  }finally{db.sql.close();}
}
await growthFlow();

// Stretch goals are presentation only; initial payment thresholds are invariant.
{
  const {reservationMilestone:milestone}=makeWorker(()=>{throw Error("No external access");});
  const initial={reservationGoal:35,paidGoal:25,capacity:10000,unlimited:true,accepting:true,guideAfterClose:true,campaign:{demo:false}};
  for(const [reserved,target] of [[34,35],[35,50],[49,50],[50,75],[74,75],[75,100],[103,125]]){
    const data={...initial,reserved}; const result=milestone(data);
    check("stretch goal "+reserved+" → "+target,result.target===target&&data.reservationGoal===35&&data.paidGoal===25&&result.percent===Math.min(100,Math.floor(reserved/target*100)));
  }
  check("stretch goal gratitude",milestone({...initial,reserved:35}).note.includes("35個のご予約ありがとうございます！")&&milestone({...initial,reserved:35}).note.includes("次の目標は50個"));
  check("stretch goal finite capacity",milestone({...initial,unlimited:false,capacity:40,reserved:35}).target===40);
  check("stretch goal no increase after closure",milestone({...initial,reserved:50,accepting:false}).target===50);
  check("stretch goal cancellation below original threshold",milestone({...initial,reserved:34}).target===35);
  check("stretch goal other artist settings",milestone({...initial,reservationGoal:60,reserved:60}).target===75);
}


async function giftFlow(){
  const db=localDB(),stripe=simulateStripe(),mail=[];
  const {worker,runPaymentAutomation}=makeWorker(stripe.fakeFetch);
  const env={DB:db,SHOW_DEMO_CAMPAIGNS:"0",RESERVATIONS_OPEN:"1",MAIL_PROVIDER:"cloudflare",MAIL_FROM:"fixture@example.test",EMAIL_VERIFICATION_SECRET:secret,STRIPE_SECRET_KEY:"fixture-only-api-key",STRIPE_WEBHOOK_SECRET:secret,STRIPE_PAYMENTS_ENABLED:"1",ADMIN_EMAIL:"admin@example.test",EMAIL:{async send(msg){mail.push(msg);}}};
  const q="?artist=gift&project=gift";
  const req=(path,method="GET",body,contentType="application/json",originHeader=origin)=>worker.fetch(new Request(origin+path,{method,headers:{Origin:originHeader,"Content-Type":contentType},...(body===undefined?{}:{body:contentType==="application/json"?JSON.stringify(body):new URLSearchParams(body)})}),env);
  const form=(path,quantity,originHeader)=>req(path,"POST",{gift_action:"increase",quantity},"application/x-www-form-urlencoded",originHeader);
  async function reserve(email,attribution){
    const vr=await req("/api/verify-email"+q,"POST",{email});assert.equal(vr.status,200);
    const {verificationId}=await vr.json(),code=mail.at(-1).text.match(/認証コード：(\d{6})/)[1];
    const r=await req("/api/reservations"+q,"POST",{name:"Fixture",email,quantity:1,verificationId,code,consent:true,price:3000,fulfillment:"shipping",shippingFee:500,postalCode:"1234567",shippingAddress:"Fixture address",attribution});
    assert.equal(r.status,201);const result=await r.json();return {id:result.id,gift:result.gift,mail:mail.at(-1).text};
  }
  try{
    await req("/api/campaign"+q);
    const future=new Date(Date.now()+86400000).toISOString(),deadline=new Date(Date.now()+3*86400000).toISOString();
    db.sql.prepare("INSERT INTO artists(slug,name) VALUES(?,?)").run("gift","Gift artist");
    db.sql.prepare("INSERT INTO projects(id,artist_slug,slug,title,price,deadline,visibility,reservation_open,shipping_fee,pickup,shipping_note) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("gift","gift","gift","Gift fixture",3000,future,"listed",1,500,"Fixture pickup","Fixture delivery");
    db.sql.prepare("INSERT INTO campaign_settings(campaign_id,reservation_goal,paid_goal,capacity) VALUES(?,?,?,?)").run("gift",3,2,6);
    db.sql.prepare("INSERT INTO project_payment_settings(campaign_id,deadline) VALUES(?,?)").run("gift",deadline);
    db.sql.prepare("INSERT INTO automation_campaigns(campaign_id,enabled,refunds_enabled) VALUES(?,1,1)").run("gift");
    const a=await reserve("gift-one@example.test");
    const edit=new URL(a.mail.match(/追加予約：(https:\/\/\S+)/)[1]).pathname;
    const share=new URL(a.mail.match(/紹介専用URL：(https:\/\/\S+)/)[1]);
    check("gift reservation email has private edit and separate referral",edit.includes("/gift-reservation/")&&!share.href.includes(a.id));
    check("gift API returns matching public share and private edit",a.gift?.shareUrl===share.href&&a.gift.editPath===edit);
    check("gift API quantity suggestion pricing",a.gift.maxQuantity===5&&a.gift.unitPrice===3000&&a.gift.shippingFee===500);
    const pageHtml=await (await req("/artists/gift/gift")).text();
    check("gift invitation visible in booking form and success markup",pageHtml.includes("自分へのひとつ、大切な人へのもうひとつ。")&&pageHtml.includes('id="quantity-cards"')&&pageHtml.includes('id="quantity-shipping-benefit"')&&pageHtml.includes('id="reservation-share-actions"')&&pageHtml.includes("追加購入せずに紹介するだけでも応援"));
    const beforeLookup=await req("/api/lookup-code"+q,"POST",{email:"gift-one@example.test"});
    const lookupId=(await beforeLookup.json()).verificationId,lookupCode=mail.at(-1).text.match(/認証コード：(\d{6})/)[1];
    const looked=await (await req("/api/lookup-reservations"+q,"POST",{email:"gift-one@example.test",verificationId:lookupId,code:lookupCode})).json();
    check("gift existing verified reservation lookup recovers links",looked.reservations[0].gift?.editPath===edit&&looked.reservations[0].gift?.shareUrl===share.href);
    const suggested=await (await req(edit+"?suggest=3")).text();
    check("gift suggested quantity requires explicit confirmation",suggested.includes('<option value="3" selected>')&&suggested.includes("9,500")&&suggested.includes("送料 ¥1,000お得")&&db.sql.prepare("SELECT quantity FROM reservations WHERE id=?").get(a.id).quantity===1);
    check("gift edit forged signature blocked",(await req(edit.slice(0,-1)+(edit.endsWith("a")?"b":"a"))).status===404);
    check("gift edit cross-origin blocked",(await form(edit,2,"https://invalid.example.test")).status===409);
    check("gift free reservation increase",(await form(edit,2)).status===303&&db.sql.prepare("SELECT quantity FROM reservations WHERE id=?").get(a.id).quantity===2);
    check("gift free quantity tracked",db.sql.prepare("SELECT reserve_added FROM gift_orders WHERE reservation_id=?").get(a.id).reserve_added===1);
    const b=await reserve("gift-two@example.test",{source:share.searchParams.get("utm_source"),medium:"referral"});
    check("gift referral validated and recorded",db.sql.prepare("SELECT source FROM fan_attribution WHERE reservation_id=?").get(b.id).source===share.searchParams.get("utm_source"));
    await runPaymentAutomation(env);
    const o=db.sql.prepare("SELECT * FROM stripe_orders WHERE reservation_id=?").get(a.id);
    const link="/payment/"+o.token+"?via=guide";
    check("gift guide contains invitation and tagged link",mail.some(m=>m.subject.includes("お支払いのご案内")&&m.text.includes(link)&&m.text.includes("プレゼント")));
    check("gift free change forbidden after guide",(await form(edit,3)).status!==303);
    check("gift payment increase before Stripe",(await form(link,3)).status===303);
    check("gift atomic payment quantities and tracking",db.sql.prepare("SELECT quantity FROM reservations WHERE id=?").get(a.id).quantity===3&&db.sql.prepare("SELECT quantity FROM stripe_orders WHERE reservation_id=?").get(a.id).quantity===3&&db.sql.prepare("SELECT payment_added FROM gift_orders WHERE reservation_id=?").get(a.id).payment_added===1);
    const page=await (await req(link)).text();
    check("gift payment page updates total",page.includes("9,500")&&page.includes('name="expected_quantity" value="3"'));
    check("gift stale checkout total rejected",(await req(link,"POST",{expected_quantity:"2"},"application/x-www-form-urlencoded")).status===409);
    const checkout=await req(link,"POST",{expected_quantity:"3"},"application/x-www-form-urlencoded");
    check("gift Stripe total exact incl shipping",checkout.status===303&&[...stripe.sessions.values()].some(x=>x.amount_total===9500));
    check("gift amount frozen after checkout",(await form(link,4)).status===409);
    check("gift email checkout attribution",db.sql.prepare("SELECT guide_checkout FROM gift_orders WHERE reservation_id=?").get(a.id).guide_checkout===1);
    check("gift report requires admin",(await req("/api/manage/gift-report?id=gift")).status===401);
  }finally{db.sql.close();}
}
await giftFlow();

{
  const js=await readFile(new URL("../public/app.js",import.meta.url),"utf8");
  const start=js.indexOf("function quantityPlan"),end=js.indexOf("function initializeBooking");
  const {quantityPlan,quantitySuggestion,quantityShippingSavings}=new Function(js.slice(start,end)+";return {quantityPlan,quantitySuggestion,quantityShippingSavings}")();
  check("shipping savings compares separate orders",quantityShippingSavings(1,500)===0&&quantityShippingSavings(2,500)===500&&quantityShippingSavings(3,500)===1000&&quantityShippingSavings(4,500)===1500&&quantityShippingSavings(5,500)===2000);
  check("shipping savings respects campaign price and free pickup",quantityShippingSavings(3,800)===1600&&quantityShippingSavings(5,0)===0&&quantityShippingSavings(3,null)===0);
  check("quantity cards preserve all 1–5 options",JSON.stringify(quantityPlan(5))===JSON.stringify({main:[1,3,5],other:[2,4]}));
  check("quantity cards respect remaining capacity",JSON.stringify(quantityPlan(2))===JSON.stringify({main:[1],other:[2]}));
  check("quantity suggestion respects capacity",quantitySuggestion(1,5)===3&&quantitySuggestion(3,5)===5&&quantitySuggestion(1,2)===0&&quantitySuggestion(5,5)===0);
}
// Print success only after every test suite, including stretch goals, completes.
console.log("touchCD isolated lifecycle checks passed: "+tests.length);
for(const label of tests)console.log("PASS "+label);
