
const growthSchema = ["CREATE TABLE IF NOT EXISTS growth_members (id TEXT PRIMARY KEY, artist_slug TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, referred_by TEXT, public_stats INTEGER NOT NULL DEFAULT 0, UNIQUE(artist_slug,email))","CREATE INDEX IF NOT EXISTS growth_members_ref ON growth_members(artist_slug,referred_by)","CREATE TABLE IF NOT EXISTS growth_sessions (digest TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES growth_members(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL)","CREATE INDEX IF NOT EXISTS growth_sessions_exp ON growth_sessions(expires_at)"];
const growthReady = new WeakSet();
async function ensureGrowth(db){
  if(growthReady.has(db))return;
  await ensureFanFeatures(db);
  await db.batch(growthSchema.map(sql=>db.prepare(sql).bind()));
  growthReady.add(db);
}
const growthRef = x=>typeof x==="string"&&/^[a-f0-9]{32}$/.test(x)?x:"";
const growthId = ()=>crypto.randomUUID().replaceAll("-","");
const growthURL = id=>fanOrigin+"/f/"+id;
const growthPath = c=>releasePath(c);
const growthDash = c=>growthPath(c)+"#fan-account";
async function growthRefMember(db,c,id,email=""){
  if(!growthRef(id))return null;
  return db.prepare("SELECT id,artist_slug,public_stats FROM growth_members WHERE id=? AND artist_slug=? AND email<>?").bind(id,c.artistSlug,email).first();
}
async function growthSource(db,c,b,email=""){
  const [source,medium]=fanSource(b);
  if(/^gift-[a-f0-9]{32}$/.test(source)){await ensureGift(db);const ref=await db.prepare("SELECT 1 AS ok FROM gift_orders g JOIN reservations r ON r.id=g.reservation_id WHERE g.referral=? AND g.campaign_id=? AND lower(r.email)<>?").bind(source.slice(5),c.id,email).first();return ref?[source,"referral"]:["direct","none"];}
  if(!source.startsWith("fan-"))return [source,medium];
  await ensureGrowth(db);
  return await growthRefMember(db,c,source.slice(4),email)?[source,"referral"]:["direct","none"];
}
async function growthStats(db,m){
  const source="fan-"+m.id;
  const [visits,fans,res]=await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM fan_visits v JOIN projects p ON p.id=v.campaign_id WHERE p.artist_slug=? AND v.source=? AND v.medium='referral'").bind(m.artist_slug,source).first(),
    db.prepare("SELECT COUNT(*) AS n FROM growth_members WHERE artist_slug=? AND referred_by=?").bind(m.artist_slug,m.id).first(),
    db.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(r.quantity),0) AS units FROM fan_attribution a JOIN reservations r ON r.id=a.reservation_id JOIN projects p ON p.id=r.campaign_id WHERE p.artist_slug=? AND a.source=? AND a.medium='referral' AND r.email_verified_at IS NOT NULL AND lower(r.email)<>?").bind(m.artist_slug,source,m.email||"").first()
  ]);
  return {visits:visits.n,fans:fans.n,reservations:res.n,units:res.units};
}
async function growthMemberSession(request,env,c){
  const token=(request.headers.get("Cookie")||"").split(";").map(s=>s.trim()).find(s=>s.startsWith("tc_growth="))?.slice(10);
  if(!/^[a-f0-9]{64}$/.test(token||"")||!mailReady(env))return null;
  const digest=await emailDigest(env,["growth-session",token]);
  return env.DB.prepare("SELECT m.* FROM growth_sessions s JOIN growth_members m ON m.id=s.member_id WHERE s.digest=? AND s.expires_at>? AND m.artist_slug=?").bind(digest,Date.now(),c.artistSlug).first();
}
const growthCookie=(token,age)=>"tc_growth="+token+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age="+age;
function growthResponse(body,cookie,status=200){
  const response=json(body,status);
  if(cookie)response.headers.append("Set-Cookie",cookie);
  return response;
}
async function growthProfile(db,m){
  const weekly=await db.prepare("SELECT active FROM fan_subscriptions WHERE scope='weekly' AND target=? AND email=?").bind(m.artist_slug,m.email).first();
  return {id:m.id,shareUrl:growthURL(m.id),stats:await growthStats(db,m),weekly:!!weekly?.active,publicStats:!!m.public_stats};
}
async function growthWeeklySetting(db,m,on){
  if(on)await db.prepare("INSERT INTO fan_subscriptions(id,scope,target,email,created_at,active) VALUES(?,'weekly',?,?,?,1) ON CONFLICT(scope,target,email) DO UPDATE SET active=1,created_at=CASE WHEN active=0 THEN excluded.created_at ELSE created_at END,id=CASE WHEN active=0 THEN excluded.id ELSE id END").bind(crypto.randomUUID(),m.artist_slug,m.email,Date.now()).run();
  else await db.prepare("UPDATE fan_subscriptions SET active=0 WHERE scope='weekly' AND target=? AND email=?").bind(m.artist_slug,m.email).run();
}
async function growthApi(request,env,c){
  if(!env.DB||!c?.managed||c.visibility!=="listed"||!mailReady(env))return json({error:"現在この機能を利用できません。"},404);
  const db=env.DB;await ensureGrowth(db);
  const me=await growthMemberSession(request,env,c);
  if(request.method==="GET")return me?json(await growthProfile(db,me)):json({error:"メール認証が必要です。"},401);
  if(request.method!=="POST")return json({error:"操作できません。"},405);
  const b=await readBody(request),action=b?.action,now=Date.now();
  if(action==="settings"||action==="logout"){
    if(!me)return json({error:"メール認証が必要です。"},401);
    if(action==="logout"){
      const token=(request.headers.get("Cookie")||"").split(";").map(s=>s.trim()).find(s=>s.startsWith("tc_growth=")).slice(10);
      await db.prepare("DELETE FROM growth_sessions WHERE digest=?").bind(await emailDigest(env,["growth-session",token])).run();
      return growthResponse({ok:true},growthCookie("",0));
    }
    if(typeof b.weekly!=="boolean"||typeof b.publicStats!=="boolean")return json({error:"設定をご確認ください。"},400);
    await growthWeeklySetting(db,me,b.weekly);
    await db.prepare("UPDATE growth_members SET public_stats=? WHERE id=?").bind(Number(b.publicStats),me.id).run();
    return json(await growthProfile(db,{...me,public_stats:Number(b.publicStats)}));
  }
  const email=asEmail(b?.email),purpose=b?.mode==="join"?"growth-join":b?.mode==="login"?"growth-login":"";
  if(!purpose||!validEmail(email)||b.consent!==true)return json({error:"メールアドレスと同意を確認してください。"},400);
  if(action==="code"){
    if(!(await fanRate(env,request,email,"growth")))return json({error:"送信回数の上限です。"},429);
    const id=crypto.randomUUID(),code=randomCode(),digest=await emailDigest(env,["growth-code",c.id,purpose,id,email,code]);
    await db.batch([
      db.prepare("DELETE FROM fan_challenges WHERE expires_at<=?").bind(now),
      db.prepare("INSERT INTO fan_challenges(id,campaign_id,email,purpose,digest,expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(campaign_id,email,purpose) DO UPDATE SET id=excluded.id,digest=excluded.digest,expires_at=excluded.expires_at,attempts=0").bind(id,c.id,email,purpose,digest,now+600000)
    ]);
    const sent=await sendMail(env,email,"【touchCD】無料ファン・マイページ認証","認証コード："+code+"\n有効期限は10分です。商品予約・購入や支払いは発生しません。\n心当たりがない場合は破棄してください。","growth-code/"+id);
    if(!sent){await db.prepare("DELETE FROM fan_challenges WHERE id=?").bind(id).run();return json({error:"メールを送信できませんでした。"},503);}
    return json({id});
  }
  if(action!=="confirm"||!uuidLike(b.id)||typeof b.code!=="string"||!/^\d{6}$/.test(b.code))return json({error:"認証コードをご確認ください。"},400);
  const digest=await emailDigest(env,["growth-code",c.id,purpose,b.id,email,b.code]);
  const check="id=? AND campaign_id=? AND email=? AND purpose=? AND expires_at>? AND attempts<5";
  const args=[b.id,c.id,email,purpose,now];
  const statements=[db.prepare("UPDATE fan_challenges SET attempts=attempts+1 WHERE "+check+" AND digest<>?").bind(...args,digest)];
  if(purpose==="growth-join"){
    const ref=await growthRefMember(db,c,b.ref,email);
    statements.push(db.prepare("INSERT INTO growth_members(id,artist_slug,email,created_at,referred_by) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM fan_challenges WHERE "+check+" AND digest=?) ON CONFLICT(artist_slug,email) DO NOTHING").bind(growthId(),c.artistSlug,email,now,ref?.id||null,...args,digest));
  }
  statements.push(db.prepare("DELETE FROM fan_challenges WHERE "+check+" AND digest=?").bind(...args,digest));
  const verified=await db.batch(statements);
  if(!verified.at(-1).meta.changes)return json({error:"認証コードが違うか、期限切れです。"},422);
  const member=await db.prepare("SELECT * FROM growth_members WHERE artist_slug=? AND email=?").bind(c.artistSlug,email).first();
  if(!member)return json({error:"無料ファン登録がまだありません。"},404);
  if(purpose==="growth-join"&&b.weekly===true)await growthWeeklySetting(db,member,true);
  const token=growthId()+growthId(),sessionDigest=await emailDigest(env,["growth-session",token]);
  await db.batch([db.prepare("DELETE FROM growth_sessions WHERE expires_at<=?").bind(now),db.prepare("INSERT INTO growth_sessions VALUES(?,?,?)").bind(sessionDigest,member.id,now+30*86400000)]);
  const profile=await growthProfile(db,member);
  if(purpose==="growth-join"&&verified[1]?.meta.changes){
    await sendMail(env,email,"【touchCD】無料ファン登録が完了しました",[c.artist+"の無料ファン登録が完了しました。商品予約・購入義務はありません。","紹介ページ："+profile.shareUrl,"紹介成果マイページ："+fanOrigin+growthDash(c),"マイページはメール認証でご本人だけが閲覧できます。","週間通知："+(profile.weekly?"希望する（マイページから停止可）":"希望しない")].join("\n\n"),"growth-welcome/"+member.id);
  }
  return growthResponse(profile,growthCookie(token,30*86400));
}
async function growthCampaignForRef(env,id){
  if(!env.DB||!growthRef(id))return null;
  await ensureReleaseDetails(env.DB);await ensureGrowth(env.DB);
  const m=await env.DB.prepare("SELECT * FROM growth_members WHERE id=?").bind(id).first();
  if(!m)return null;
  const p=await env.DB.prepare("SELECT id FROM projects WHERE artist_slug=? AND visibility='listed' ORDER BY reservation_open DESC,created_at DESC,id DESC LIMIT 1").bind(m.artist_slug).first();
  const c=p&&await findCampaign(env,{id:p.id});
  return c?{m,c}:null;
}
function growthQr(id){
  const qr=qrcode(0,"M");qr.addData(growthURL(id));qr.make();
  return qr;
}
function growthCardSvg(c,m,stats){
  const qr=growthQr(m.id),n=qr.getModuleCount(),cell=8,offset=60,top=270;
  let squares="";
  for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(qr.isDark(y,x))squares+="M"+(offset+x*cell)+" "+(top+y*cell)+"h"+cell+"v"+cell+"h-"+cell+"z";
  return '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="720" viewBox="0 0 900 720"><rect width="900" height="720" rx="24" fill="#17151b"/><text x="60" y="76" fill="#dfbb82" font-size="30" font-family="sans-serif">touchCD MUSIC DISCOVERY</text><text x="60" y="145" fill="#fff" font-size="46" font-family="sans-serif">'+escaped(c.artist.slice(0,18))+'</text><text x="60" y="200" fill="#fff" font-size="30" font-family="sans-serif">'+escaped(c.title.slice(0,32))+'</text><rect x="'+(offset-32)+'" y="'+(top-32)+'" width="'+(n*cell+64)+'" height="'+(n*cell+64)+'" fill="#fff" rx="4"/><path fill="#000" d="'+squares+'"/><text x="530" y="320" fill="#fff" font-size="28" font-family="sans-serif">音楽を聴いてみる</text><text x="530" y="372" fill="#dfbb82" font-size="26" font-family="sans-serif">無料・購入不要</text>'+(stats?'<text x="530" y="440" fill="#fff" font-size="25" font-family="sans-serif">紹介ファン '+stats.fans+' 人</text>':'')+'<text x="60" y="665" fill="#fff" font-size="22" font-family="sans-serif">QRコードから音楽紹介ページへ</text></svg>';
}
function growthRedirect(request,c,ref=""){
  const url=new URL(releasePath(c),request.url),incoming=new URL(request.url);
  for(const key of ["utm_source","utm_medium","utm_campaign","utm_content"])if(incoming.searchParams.has(key))url.searchParams.set(key,incoming.searchParams.get(key));
  if(ref){url.searchParams.set("ref",ref);url.searchParams.set("utm_source","fan-"+ref);url.searchParams.set("utm_medium","referral");}
  url.hash="fan-community";
  return new Response(null,{status:302,headers:{Location:url.href,"Cache-Control":"no-store"}});
}
async function growthPage(request,env,c){
  if(!c?.managed||c.visibility!=="listed")return assetResponse(request,"/",notFound(request),404);
  const requested=new URL(request.url).searchParams.get("ref");
  await ensureGrowth(env.DB);
  const member=await growthRefMember(env.DB,c,requested);
  return growthRedirect(request,c,member?.id||"");
}
async function growthExistingPage(request,env,c,html){
  const split=html.includes("<!--growth-audio-->");
  const clear=()=>html.replace("<!--growth-inline-->","").replace("<!--growth-audio-->","").replace("<!--growth-support-->","");
  if(!c?.managed||c.visibility!=="listed"||!env.DB)return clear();
  try{
    const db=env.DB;await ensureGrowth(db);
    const query=new URL(request.url).searchParams;
    const source=query.get("utm_source")||"";
    const requested=query.get("ref")||(source.startsWith("fan-")?source.slice(4):"");
    const member=await growthRefMember(db,c,requested);
    const f=await fanPublic(db,c),ref=member?.id||"",stats=member?.public_stats?await growthStats(db,member):null;
  const audio=f.audio?'<section class="growth-player" aria-label="楽曲試聴"><div class="growth-player-fallback"><span class="growth-eyebrow">無料試聴</span><h2>'+escaped(f.audio.title)+'</h2></div><audio controls preload="none" aria-label="'+escaped(f.audio.title)+'" src="'+escaped(f.audio.url)+'"></audio><div class="growth-player-ui" hidden><button type="button" class="growth-play" aria-label="試聴を再生"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4v16l13-8z"/></svg></button><div class="growth-track"><small>無料試聴</small><strong>'+escaped(f.audio.title.replace(/（30秒試聴）$/,""))+'</strong><div class="growth-trackline"><progress value="0" max="1" aria-label="再生位置"></progress><span class="growth-time">--:--</span></div></div></div><p class="growth-audio-status" role="status"></p></section>':'<section class="growth-player"><p>現在公開中の試聴音源はありません。</p></section>';
    const block='<div class="growth-inline growth-theme" id="'+(split?"fan-share":"fan-community")+'" data-growth data-artist="'+escaped(c.artistSlug)+'" data-project="'+escaped(c.slug)+'" data-share-path="'+escaped(releasePath(c))+'" data-ref="'+escaped(ref)+'"><section class="growth-hero"><div class="growth-heading"><p class="growth-eyebrow">MUSIC &amp; SHARE</p>'+(split?"":"<h2>まずは音楽を聴いてみる</h2>")+'</div>'+(split?"":audio)+'<div id="growth-share"><h2>好きな音楽を友人に届ける</h2><p class="growth-muted">登録不要。聴いてほしい人に送るだけ。</p></div>'+(stats?'<p class="growth-muted">この紹介から生まれた新しいファン：'+stats.fans+'人</p>':'')+'</section><section class="growth-section growth-join" id="fan-account"><div class="growth-joinicon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"/></svg></div><div class="growth-jointext"><h2>'+escaped(c.artist)+'を応援する</h2><p class="growth-muted">無料でファン登録。紹介した成果や活動報告を確認できます。購入義務はありません。</p><div id="growth-account"><p>読み込み中…</p></div></div></section><dialog class="growth-dialog" id="growth-dialog" aria-labelledby="growth-form-heading"><div id="growth-form"></div></dialog></div>';
    const audioBlock='<div class="growth-theme growth-listen" id="fan-community" data-growth-audio><p class="growth-eyebrow">LISTEN</p><h2>まずは'+escaped(c.artist)+'の音楽を聴いてみる</h2>'+audio+'<a class="growth-listen-share" href="#fan-share">この曲を友人に紹介する ↓</a></div>';
    const support=f.messages.length?'<section class="izumi-short-detail" aria-label="ファンの応援"><h2>ファンの皆さんからの応援</h2><blockquote>'+escaped(f.messages[0].message.slice(0,100))+(f.messages[0].message.length>100?"…":"")+'</blockquote><p>'+escaped(f.messages[0].nickname)+' さん</p></section>':"";
    return html.replace("<!--growth-inline-->",block).replace("<!--growth-audio-->",split?audioBlock:"").replace("<!--growth-support-->",support);
  }catch(error){console.error("Music community unavailable",error?.name);return clear();}
}
async function growthRefRoute(request,env,id,card){
  if(!["GET","HEAD"].includes(request.method))return json({error:"操作できません。"},405);
  const result=await growthCampaignForRef(env,id);
  if(!result)return assetResponse(request,"/",notFound(request),404);
  if(!card)return growthRedirect(request,result.c,result.m.id);
  const stats=result.m.public_stats?await growthStats(env.DB,result.m):null;
  return new Response(request.method==="HEAD"?null:growthCardSvg(result.c,result.m,stats),{headers:{"Content-Type":"image/svg+xml; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; sandbox","Referrer-Policy":"no-referrer"}});
}
async function growthAnalytics(db,c){
  await ensureGrowth(db);
  const [counts,weekly,visits,res]=await Promise.all([
    db.prepare("SELECT COUNT(*) AS members,COALESCE(SUM(CASE WHEN referred_by IS NOT NULL THEN 1 ELSE 0 END),0) AS referred FROM growth_members WHERE artist_slug=?").bind(c.artistSlug).first(),
    db.prepare("SELECT COUNT(*) AS n FROM fan_subscriptions WHERE scope='weekly' AND target=? AND active=1").bind(c.artistSlug).first(),
    db.prepare("SELECT COUNT(*) AS n FROM fan_visits v JOIN projects p ON p.id=v.campaign_id JOIN growth_members m ON v.source='fan-'||m.id AND m.artist_slug=p.artist_slug WHERE p.artist_slug=? AND v.medium='referral'").bind(c.artistSlug).first(),
    db.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(r.quantity),0) AS units FROM fan_attribution a JOIN reservations r ON r.id=a.reservation_id JOIN projects p ON p.id=r.campaign_id JOIN growth_members m ON a.source='fan-'||m.id AND m.artist_slug=p.artist_slug WHERE p.artist_slug=? AND a.medium='referral' AND r.email_verified_at IS NOT NULL AND lower(r.email)<>m.email").bind(c.artistSlug).first()
  ]);
  return {...counts,weekly:weekly.n,visits:visits.n,reservations:res.n,units:res.units};
}
async function runGrowthWeekly(env,now=Date.now()){
  if(!env.DB||!mailReady(env))return;
  const jst=new Date(now+9*3600000),day=jst.getUTCDay();
  if(day!==1||jst.getUTCHours()<18)return;
  const date=jst.toISOString().slice(0,10),event="weekly:"+date,db=env.DB;
  await ensureReleaseDetails(db);await ensureGrowth(db);
  const cutoff=Date.parse(date+"T00:00:00+09:00");
  const rows=(await db.prepare("SELECT s.id AS sid,m.* FROM fan_subscriptions s JOIN growth_members m ON m.artist_slug=s.target AND m.email=s.email WHERE s.scope='weekly' AND s.active=1 AND s.created_at<? AND EXISTS(SELECT 1 FROM projects p WHERE p.artist_slug=m.artist_slug AND p.visibility='listed') AND NOT EXISTS(SELECT 1 FROM fan_notices n WHERE n.subscription_id=s.id AND n.event=?) LIMIT 40").bind(cutoff,event).all()).results;
  for(const r of rows){
    const result=await growthCampaignForRef(env,r.id);if(!result)continue;
    const {c}=result;
    const claimed=await db.prepare("INSERT OR IGNORE INTO fan_notices SELECT ?,?,'claimed',? WHERE EXISTS(SELECT 1 FROM fan_subscriptions WHERE id=? AND active=1)").bind(r.sid,event,now,r.sid).run();
    if(!claimed.meta.changes)continue;
    const stats=await growthStats(db,r),f=await fanPublic(db,c);
    const titles=f.posts.filter(p=>p.created_at>=now-7*86400000).slice(0,3).map(p=>p.title);
    const stop=fanOrigin+"/fan-unsubscribe?id="+r.sid+"&token="+await emailDigest(env,["fan-unsubscribe",r.sid]);
    const sent=await sendMail(env,r.email,"【touchCD】"+c.artist+"・週間応援レポート",[c.artist+"の音楽を応援していただきありがとうございます。","これまでの紹介ページ訪問（計測セッション）："+stats.visits+"／新しいファン："+stats.fans+"人／現在有効な予約："+stats.units+"個",titles.length?"今週の公開活動報告：\n"+titles.join("\n"):"今週の新しい活動報告はありません。","今週の応援活動（任意）：音楽が好きなご友人に一曲紹介してみませんか？",growthURL(r.id),"紹介成果マイページ（メール認証）："+fanOrigin+growthDash(c),"配信停止："+stop].join("\n\n"),"growth-weekly/"+r.sid+"/"+date);
    await db.prepare("UPDATE fan_notices SET status=? WHERE subscription_id=? AND event=?").bind(sent?"sent":"failed",r.sid,event).run();
  }
}
