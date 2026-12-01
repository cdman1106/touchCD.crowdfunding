const fanSchema = ["CREATE TABLE IF NOT EXISTS fan_visits (campaign_id TEXT NOT NULL, visitor TEXT NOT NULL, source TEXT NOT NULL, medium TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(campaign_id,visitor))","CREATE TABLE IF NOT EXISTS fan_attribution (reservation_id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE, source TEXT NOT NULL, medium TEXT NOT NULL)","CREATE TABLE IF NOT EXISTS fan_messages (reservation_id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE, campaign_id TEXT NOT NULL, nickname TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), created_at INTEGER NOT NULL)","CREATE TABLE IF NOT EXISTS fan_posts (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)","CREATE TABLE IF NOT EXISTS fan_content (campaign_id TEXT PRIMARY KEY, audio_title TEXT NOT NULL DEFAULT '', audio_url TEXT NOT NULL DEFAULT '', audio_approved INTEGER NOT NULL DEFAULT 0, poll_id TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', options TEXT NOT NULL DEFAULT '[]', poll_open INTEGER NOT NULL DEFAULT 0)","CREATE TABLE IF NOT EXISTS fan_votes (poll_id TEXT NOT NULL, voter TEXT NOT NULL, choice INTEGER NOT NULL, PRIMARY KEY(poll_id,voter))","CREATE TABLE IF NOT EXISTS fan_challenges (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, email TEXT NOT NULL, purpose TEXT NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE(campaign_id,email,purpose))","CREATE TABLE IF NOT EXISTS fan_subscriptions (id TEXT PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, UNIQUE(scope,target,email))","CREATE TABLE IF NOT EXISTS fan_notices (subscription_id TEXT NOT NULL, event TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(subscription_id,event))","CREATE INDEX IF NOT EXISTS fan_subscriptions_target ON fan_subscriptions(scope,target,active)","CREATE INDEX IF NOT EXISTS fan_posts_campaign ON fan_posts(campaign_id,published,created_at)","CREATE INDEX IF NOT EXISTS fan_visits_campaign ON fan_visits(campaign_id,source,medium)"];

fanSchema.push("CREATE TABLE IF NOT EXISTS fan_audio_files (campaign_id TEXT PRIMARY KEY, base64 TEXT NOT NULL)");
fanSchema.push("CREATE TABLE IF NOT EXISTS fan_funnel_events (campaign_id TEXT NOT NULL, visitor TEXT NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(campaign_id,visitor,event))");
const funnelEvents = new Set(["page_view","page_top","page_product","page_experience","page_artist","page_making","page_payment","page_delivery","page_live","page_faq","page_reserve","audio_play","reserve_link","scroll_half","stay_30s","reserve_open","form_start","form_invalid","form_submit","code_sent","send_error","verify_attempt","verify_error","reserve_close","invalid_name","invalid_email","invalid_quantity","invalid_fulfillment","invalid_postalCode","invalid_shippingAddress","invalid_consent","reason_contents","reason_price","reason_how","reason_timing","reason_form","reason_later","reason_other"]);
async function recordFunnel(db,c,visitor,event){if(!uuidLike(visitor))return;await db.prepare("INSERT OR IGNORE INTO fan_funnel_events VALUES (?,?,?,?)").bind(c.id,visitor,event,Date.now()).run();}
const fanReady = new WeakSet();
async function ensureFanFeatures(db) {
  if (fanReady.has(db)) return;
  await db.batch(fanSchema.map(sql=>db.prepare(sql).bind()));
  fanReady.add(db);
}
const fanText = (v,n) => typeof v==="string" ? v.trim().slice(0,n) : "";
const fanTag = (v, fallback) => typeof v==="string" && /^[a-z0-9_-]{1,48}$/i.test(v) ? v.toLowerCase() : fallback;
const fanSource = b => [fanTag(b?.source,"direct"),fanTag(b?.medium,"none")];
const fanOrigin = "https://touchcd-crowdfunding.com";
function fanAudioUrl(v) {
  try {const u=new URL(v);return u.protocol==="https:"&&!u.username&&!u.password&&/\.(mp3|m4a|ogg|wav|aac|opus|webm)$/i.test(u.pathname)?u.href:"";}catch{return "";}
}
async function fanPublic(db,c) {
  const [posts,messages,content]=await Promise.all([
    db.prepare("SELECT id,title,body,created_at,updated_at FROM fan_posts WHERE campaign_id=? AND published=1 ORDER BY created_at DESC LIMIT 40").bind(c.id).all(),
    db.prepare("SELECT m.nickname,m.message,m.created_at FROM fan_messages m JOIN reservations r ON r.id=m.reservation_id WHERE m.campaign_id=? AND m.status='approved' AND r.email_verified_at IS NOT NULL ORDER BY m.created_at DESC LIMIT 40").bind(c.id).all(),
    db.prepare("SELECT * FROM fan_content WHERE campaign_id=?").bind(c.id).first()
  ]);
  const poll=content?.poll_open&&content.poll_id?{id:content.poll_id,question:content.question,options:JSON.parse(content.options)}:null;
  return {posts:posts.results,messages:messages.results,audio:content?.audio_approved&&content.audio_url?{title:content.audio_title,url:content.audio_url}:null,poll,canFavorite:Date.now()<c.closesAt&&c.reservationOpen};
}
async function fanRate(env,request,email,purpose) {
  const now=Date.now();
  for(const [scope,limit] of [["ip:"+ (request.headers.get("CF-Connecting-IP")||"unknown"),30],["email:"+email,5]]){
    const key=await emailDigest(env,["fan-rate",purpose,scope]);
    if(!(await throttle(env.DB,key,now,3600000,limit).run()).meta.changes)return false;
  }
  return true;
}
async function fanApi(request,env,c) {
  if(!env.DB||!c||c.demo)return json({error:"この作品では利用できません。"},404);
  const db=env.DB;await ensureFanFeatures(db);
  if(request.method==="GET")return json(await fanPublic(db,c));
  if(request.method!=="POST")return json({error:"操作できません。"},405);
  const b=await readBody(request),a=b?.action,now=Date.now();
  if(a==="funnel"){
    if(!uuidLike(b.visitor)||!funnelEvents.has(b.event))return json({error:"無効なイベント"},400);
    if(b.event.startsWith("reason_")){await db.prepare("INSERT OR IGNORE INTO fan_funnel_events SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM fan_funnel_events WHERE campaign_id=? AND visitor=? AND event LIKE 'reason_%')").bind(c.id,b.visitor,b.event,now,c.id,b.visitor).run();}else await recordFunnel(db,c,b.visitor,b.event);return json({ok:true});
  }
  if(a==="visit"){
    if(!uuidLike(b.visitor))return json({error:"無効な識別子"},400);
    const [source,medium]=await growthSource(db,c,b);
    await db.prepare("INSERT OR IGNORE INTO fan_visits VALUES (?,?,?,?,?)").bind(c.id,b.visitor,source,medium,now).run();
    return json({ok:true});
  }
  if(!mailReady(env))return json({error:"現在メール認証を利用できません。"},503);
  if(a==="message"){
    if(!uuidLike(b.reservationId)||typeof b.token!=="string"||b.token!==await emailDigest(env,["fan-message",c.id,b.reservationId]))return json({error:"予約認証が必要です。"},403);
    const nickname=fanText(b.nickname,40)||"匿名",message=fanText(b.message,400);
    if(!message||b.consent!==true)return json({error:"メッセージと公開への同意をご確認ください。"},400);
    const saved=await db.prepare("INSERT INTO fan_messages SELECT id,campaign_id,?,?,'pending',? FROM reservations WHERE id=? AND campaign_id=? AND email_verified_at IS NOT NULL ON CONFLICT(reservation_id) DO NOTHING").bind(nickname,message,now,b.reservationId,c.id).run();
    return saved.meta.changes?json({ok:true}):json({error:"送信済み、または有効な予約がありません。"},409);
  }
  const email=asEmail(b?.email),purpose=b?.purpose;
  if(!validEmail(email)||!["favorite","follow","vote","message"].includes(purpose))return json({error:"メールアドレスと操作をご確認ください。"},400);
  if(a==="code"){
    if(b.consent!==true)return json({error:"利用目的への同意が必要です。"},400);
    if(purpose==="favorite"&&(!(await publicData(env,c)).accepting))return json({error:"予約受付は終了しています。"},409);
    if(purpose==="vote"&&!(await fanPublic(db,c)).poll)return json({error:"投票は受け付けていません。"},409);
    if(!(await fanRate(env,request,email,purpose)))return json({error:"送信回数の上限です。時間をおいてください。"},429);
    const id=crypto.randomUUID(),code=randomCode(),digest=await emailDigest(env,["fan-code",c.id,purpose,id,email,code]);
    await db.batch([
      db.prepare("DELETE FROM fan_challenges WHERE expires_at<=?").bind(now),
      db.prepare("INSERT INTO fan_challenges(id,campaign_id,email,purpose,digest,expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(campaign_id,email,purpose) DO UPDATE SET id=excluded.id,digest=excluded.digest,expires_at=excluded.expires_at,attempts=0").bind(id,c.id,email,purpose,digest,now+600000)
    ]);
    const sent=await sendMail(env,email,"【touchCD】メール認証コード","認証コード："+code+"\n有効期限は10分です。心当たりがない場合は破棄してください。","fan-code/"+id);
    if(!sent){await db.prepare("DELETE FROM fan_challenges WHERE id=?").bind(id).run();return json({error:"メールを送信できませんでした。"},503);}
    return json({id});
  }
  if(a!=="confirm"||!uuidLike(b.id)||typeof b.code!=="string"||!/^\d{6}$/.test(b.code)||b.consent!==true)return json({error:"認証内容をご確認ください。"},400);
  const digest=await emailDigest(env,["fan-code",c.id,purpose,b.id,email,b.code]);
  const check="id=? AND campaign_id=? AND email=? AND purpose=? AND expires_at>? AND attempts<5";
  const args=[b.id,c.id,email,purpose,now];
  const attempt=db.prepare("UPDATE fan_challenges SET attempts=attempts+1 WHERE "+check+" AND digest<>?").bind(...args,digest);
  const consume=db.prepare("DELETE FROM fan_challenges WHERE "+check+" AND digest=?").bind(...args,digest);
  let action,markExisting;
  if(purpose==="vote"){
    const poll=(await fanPublic(db,c)).poll;
    if(!poll||b.pollId!==poll.id||!Number.isInteger(b.choice)||b.choice<0||b.choice>=poll.options.length)return json({error:"投票内容が更新されました。"},409);
    const voter=await emailDigest(env,["fan-voter",poll.id,email]);
    action=db.prepare("INSERT INTO fan_votes SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM fan_challenges WHERE "+check+" AND digest=?) AND EXISTS(SELECT 1 FROM fan_content WHERE campaign_id=? AND poll_id=? AND poll_open=1) ON CONFLICT(poll_id,voter) DO NOTHING").bind(poll.id,voter,b.choice,...args,digest,c.id,poll.id);
  }else if(purpose==="message"){
    const nickname=fanText(b.nickname,40)||"匿名",message=fanText(b.message,400);
    if(!message)return json({error:"メッセージを入力してください。"},400);
    action=db.prepare("INSERT INTO fan_messages SELECT r.id,r.campaign_id,?,?,'pending',? FROM reservations r WHERE r.campaign_id=? AND r.email=? AND r.email_verified_at IS NOT NULL AND EXISTS(SELECT 1 FROM fan_challenges WHERE "+check+" AND digest=?) ON CONFLICT(reservation_id) DO NOTHING").bind(nickname,message,now,c.id,email,...args,digest);
  }else{
    if(purpose==="favorite"&&(!(await publicData(env,c)).accepting))return json({error:"予約受付は終了しています。"},409);
    const target=purpose==="favorite"?c.id:c.artistSlug;
    const subscriptionId=crypto.randomUUID();
    action=db.prepare("INSERT INTO fan_subscriptions(id,scope,target,email,created_at,active) SELECT ?,?,?,?,?,1 WHERE EXISTS(SELECT 1 FROM fan_challenges WHERE "+check+" AND digest=?) ON CONFLICT(scope,target,email) DO UPDATE SET active=1,created_at=CASE WHEN active=0 THEN excluded.created_at ELSE created_at END,id=CASE WHEN active=0 THEN excluded.id ELSE id END").bind(subscriptionId,purpose,target,email,now,...args,digest);
    if(purpose==="follow")markExisting=db.prepare("INSERT OR IGNORE INTO fan_notices SELECT s.id,'new:'||p.id,'existing',? FROM fan_subscriptions s JOIN projects p ON p.artist_slug=s.target AND p.visibility='listed' WHERE s.id=? AND s.active=1").bind(now,subscriptionId);
  }
  const [,saved,verified]=await db.batch([attempt,action,consume,...(markExisting?[markExisting]:[])]);
  if(!verified.meta.changes)return json({error:"認証コードが違うか、期限切れです。"},422);
  if(!saved.meta.changes)return json({error:"送信済み、または対象の予約がありません。"},409);
  return json({ok:true});
}
async function fanManage(request,env,c) {
  if(!c||c.demo)return json({error:"サンプル作品では利用できません。"},404);
  const db=env.DB;await ensureFanFeatures(db);
  if(request.method==="GET"){
    const [visits,reserved,messages,posts,content,subscriptions,notices]=await Promise.all([
      db.prepare("SELECT source,medium,COUNT(*) AS visits FROM fan_visits WHERE campaign_id=? GROUP BY source,medium").bind(c.id).all(),
      db.prepare("SELECT COALESCE(a.source,'unknown') AS source,COALESCE(a.medium,'none') AS medium,COUNT(*) AS reservations,SUM(r.quantity) AS quantity FROM reservations r LEFT JOIN fan_attribution a ON a.reservation_id=r.id WHERE r.campaign_id=? AND r.email_verified_at IS NOT NULL GROUP BY 1,2").bind(c.id).all(),
      db.prepare("SELECT m.reservation_id,m.nickname,m.message,m.status,m.created_at FROM fan_messages m JOIN reservations r ON r.id=m.reservation_id WHERE m.campaign_id=? ORDER BY m.created_at DESC LIMIT 200").bind(c.id).all(),
      db.prepare("SELECT * FROM fan_posts WHERE campaign_id=? ORDER BY created_at DESC LIMIT 100").bind(c.id).all(),
      db.prepare("SELECT * FROM fan_content WHERE campaign_id=?").bind(c.id).first(),
      db.prepare("SELECT scope,COUNT(*) AS count FROM fan_subscriptions WHERE active=1 AND ((scope='favorite' AND target=?) OR (scope='follow' AND target=?)) GROUP BY scope").bind(c.id,c.artistSlug).all(),
      db.prepare("SELECT n.status,COUNT(*) AS count FROM fan_notices n JOIN fan_subscriptions s ON s.id=n.subscription_id WHERE ((s.scope='favorite' AND s.target=?) OR (s.scope='follow' AND s.target=?)) AND n.status<>'existing' GROUP BY n.status").bind(c.id,c.artistSlug).all()
    ]);
    const votes=content?.poll_id? (await db.prepare("SELECT choice,COUNT(*) AS count FROM fan_votes WHERE poll_id=? GROUP BY choice").bind(content.poll_id).all()).results:[];
    const funnel=(await db.prepare("SELECT event,COUNT(*) AS sessions FROM fan_funnel_events WHERE campaign_id=? AND visitor IN (SELECT visitor FROM fan_funnel_events WHERE campaign_id=? AND event='page_view') GROUP BY event").bind(c.id,c.id).all()).results;
    return json({funnel,visits:visits.results,reserved:reserved.results,messages:messages.results,posts:posts.results,content,votes,subscriptions:subscriptions.results,notices:notices.results,growth:await growthAnalytics(db,c)});
  }
  if(request.method!=="PUT")return json({error:"操作できません。"},405);
  const b=await readBody(request,850000),a=b?.action,now=Date.now();
  if(a==="audioUpload"){
    const title=fanText(b.title,100),encoded=b.base64;
    if(!title||b.rightsConfirmed!==true||b.approved!==true)return json({error:"楽曲名と公開許可・公開への同意を確認してください。"},400);
    if(typeof encoded!=="string"||encoded.length>800000||!(/^[A-Za-z0-9+/]+={0,2}$/).test(encoded))return json({error:"600KB以内のMP3を選択してください。"},400);
    let bytes;try{bytes=atob(encoded);}catch{return json({error:"無効なMP3ファイルです。"},400);}
    if(bytes.length<128||bytes.length>600000||!(bytes.startsWith("ID3")||(bytes.charCodeAt(0)===255&&(bytes.charCodeAt(1)&224)===224)))return json({error:"600KB以内のMP3を選択してください。"},400);
    const url=fanOrigin+"/fan-audio/"+encodeURIComponent(c.id)+".mp3";
    await db.batch([db.prepare("INSERT INTO fan_audio_files VALUES(?,?) ON CONFLICT(campaign_id) DO UPDATE SET base64=excluded.base64").bind(c.id,encoded),db.prepare("INSERT INTO fan_content(campaign_id,audio_title,audio_url,audio_approved) VALUES(?,?,?,1) ON CONFLICT(campaign_id) DO UPDATE SET audio_title=excluded.audio_title,audio_url=excluded.audio_url,audio_approved=1").bind(c.id,title,url)]);
  }else if(a==="moderate"){
    if(!uuidLike(b.id)||!["approved","rejected","pending"].includes(b.status))return json({error:"操作をご確認ください。"},400);
    await db.prepare("UPDATE fan_messages SET status=? WHERE reservation_id=? AND campaign_id=?").bind(b.status,b.id,c.id).run();
  }else if(a==="post"){
    const title=fanText(b.title,100),body=fanText(b.body,4000);
    if(!title||!body)return json({error:"タイトルと本文を入力してください。"},400);
    const id=b.id||crypto.randomUUID();if(!uuidLike(id))return json({error:"無効な投稿ID"},400);
    if(b.id){await db.prepare("UPDATE fan_posts SET title=?,body=?,published=?,updated_at=? WHERE id=? AND campaign_id=?").bind(title,body,Number(b.published===true),now,id,c.id).run();}
    else{await db.prepare("INSERT INTO fan_posts VALUES(?,?,?,?,?,?,?)").bind(id,c.id,title,body,Number(b.published===true),now,now).run();}
  }else if(a==="deletePost"){
    if(!uuidLike(b.id))return json({error:"無効な投稿ID"},400);
    await db.prepare("DELETE FROM fan_posts WHERE id=? AND campaign_id=?").bind(b.id,c.id).run();
  }else if(a==="audio"){
    const title=fanText(b.title,100),raw=fanText(b.url,1000),url=raw?fanAudioUrl(raw):"";
    if(raw&&!url)return json({error:"HTTPSの直接音声ファイルURLを指定してください。"},400);
    if(b.approved===true&&(!title||!url||b.rightsConfirmed!==true))return json({error:"音源名・URL・権利者の公開承認を確認してください。"},400);
    await db.prepare("INSERT INTO fan_content(campaign_id,audio_title,audio_url,audio_approved) VALUES(?,?,?,?) ON CONFLICT(campaign_id) DO UPDATE SET audio_title=excluded.audio_title,audio_url=excluded.audio_url,audio_approved=excluded.audio_approved").bind(c.id,title,url,Number(b.approved===true)).run();
  }else if(a==="poll"){
    const question=fanText(b.question,160),options=Array.isArray(b.options)?b.options.map(v=>fanText(v,80)).filter(Boolean):[];
    if(!question||options.length<2||options.length>8||new Set(options).size!==options.length)return json({error:"質問と重複しない選択肢2〜8件が必要です。"},400);
    const prev=await db.prepare("SELECT * FROM fan_content WHERE campaign_id=?").bind(c.id).first(),encoded=JSON.stringify(options);
    const pollId=prev?.poll_id&&prev.question===question&&prev.options===encoded?prev.poll_id:crypto.randomUUID();
    await db.prepare("INSERT INTO fan_content(campaign_id,poll_id,question,options,poll_open) VALUES(?,?,?,?,?) ON CONFLICT(campaign_id) DO UPDATE SET poll_id=excluded.poll_id,question=excluded.question,options=excluded.options,poll_open=excluded.poll_open").bind(c.id,pollId,question,encoded,Number(b.open===true)).run();
  }else return json({error:"不明な操作です。"},400);
  return json({ok:true});
}
async function fanUnsubscribe(request,env,url){
  if(!env.DB)return json({error:"利用できません。"},503);
  const id=url.searchParams.get("id"),token=url.searchParams.get("token");
  if(!uuidLike(id)||!mailReady(env)||token!==await emailDigest(env,["fan-unsubscribe",id]))return assetResponse(request,"/",shell(request,"<main class='shell'><h1>リンクが無効です</h1></main>",{unlisted:true}),400);
  if(request.method==="POST"){
    if(request.headers.get("Origin")!==url.origin)return json({error:"操作を確認できません。"},403);
    await ensureFanFeatures(env.DB);
    await env.DB.prepare("UPDATE fan_subscriptions SET active=0 WHERE id=?").bind(id).run();
    return assetResponse(request,"/",shell(request,"<main class='shell'><h1>通知を停止しました</h1><p>予約・決済に必要な連絡は引き続きお送りします。</p></main>",{unlisted:true}));
  }
  if(request.method!=="GET")return json({error:"操作できません。"},405);
  return assetResponse(request,"/",shell(request,"<main class='shell'><h1>メール通知を停止する</h1><p>この通知登録のみ解除します。予約には影響しません。</p><form method='post'><button class='primary' type='submit'>通知を停止する</button></form></main>",{unlisted:true}));
}
async function runFanNotices(env){
  if(!env.DB||!mailReady(env))return;
  const db=env.DB,now=Date.now();await ensureReleaseDetails(db);await ensureFanFeatures(db);
  const rows=(await db.prepare("SELECT s.id AS sid,s.email,s.scope,s.target,p.id AS project_id,p.title,p.deadline,p.artist_slug,p.slug FROM fan_subscriptions s JOIN projects p ON ((s.scope='favorite' AND p.id=s.target AND p.visibility<>'draft' AND p.reservation_open=1 AND julianday(p.deadline)>julianday('now') AND julianday(p.deadline)<=julianday('now','+2 days') AND NOT EXISTS(SELECT 1 FROM reservations r WHERE r.campaign_id=p.id AND r.email=s.email AND r.email_verified_at IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM automation_campaigns a WHERE a.campaign_id=p.id AND a.outcome IS NOT NULL)) OR (s.scope='follow' AND p.artist_slug=s.target AND p.visibility='listed')) WHERE s.active=1 AND NOT EXISTS(SELECT 1 FROM fan_notices n WHERE n.subscription_id=s.id AND n.event=CASE WHEN s.scope='follow' THEN 'new:'||p.id WHEN julianday(p.deadline)<=julianday('now','+8 hours') THEN '8h:'||p.id ELSE '48h:'||p.id END) LIMIT 40").all()).results;
  for(const r of rows){
    const c=await findCampaign(env,{id:r.project_id});if(!c||c.demo)continue;
    if(r.scope==="favorite"&&(!(await publicData(env,c)).accepting))continue;
    const event=r.scope==="follow"?"new:"+c.id:(Date.parse(r.deadline)-now<=8*3600000?"8h:":"48h:")+c.id;
    const claimed=await db.prepare("INSERT OR IGNORE INTO fan_notices SELECT ?,?,'claimed',? WHERE EXISTS(SELECT 1 FROM fan_subscriptions WHERE id=? AND active=1)").bind(r.sid,event,now,r.sid).run();
    if(!claimed.meta.changes)continue;
    const stop=fanOrigin+"/fan-unsubscribe?id="+r.sid+"&token="+await emailDigest(env,["fan-unsubscribe",r.sid]);
    const subject=r.scope==="follow"?"【touchCD】フォロー中のアーティストの新しい作品":"【touchCD】お気に入り作品の予約締切が近づいています";
    const body=[c.artist+" / "+c.title,r.scope==="follow"?"新しい作品が公開されました。":"無料予約の締切が近づいています。",fanOrigin+releasePath(c),"このメールはご自身で登録した通知です。","配信停止："+stop].join("\n\n");
    const sent=await sendMail(env,r.email,subject,body,"fan-notice/"+r.sid+"/"+event);
    await db.prepare("UPDATE fan_notices SET status=? WHERE subscription_id=? AND event=?").bind(sent?"sent":"failed",r.sid,event).run();
  }
}

async function serveFanAudio(request,env,id){
  if(!env.DB||!["GET","HEAD"].includes(request.method))return new Response(null,{status:404});
  const c=await findCampaign(env,{id});
  if(!c||c.demo)return new Response(null,{status:404});
  await ensureFanFeatures(env.DB);
  const row=await env.DB.prepare("SELECT f.base64 FROM fan_audio_files f JOIN fan_content c ON c.campaign_id=f.campaign_id WHERE f.campaign_id=? AND c.audio_approved=1 AND c.audio_url=?").bind(id,fanOrigin+"/fan-audio/"+encodeURIComponent(id)+".mp3").first();
  if(!row)return new Response(null,{status:404,headers:{"Cache-Control":"no-store"}});
  const bytes=Uint8Array.from(atob(row.base64),c=>c.charCodeAt(0)),size=bytes.length;
  const headers={"Content-Type":"audio/mpeg","Cache-Control":"no-store","Accept-Ranges":"bytes","X-Content-Type-Options":"nosniff"};
  let start=0,end=size-1,status=200;
  const range=request.headers.get("Range");
  if(range){
    const m=range.match(/^bytes=(\d*)-(\d*)$/);
    if(!m||(!m[1]&&!m[2]))return new Response(null,{status:416,headers:{...headers,"Content-Range":"bytes */"+size}});
    if(!m[1])start=Math.max(0,size-Number(m[2]));else {start=Number(m[1]);if(m[2])end=Math.min(end,Number(m[2]));}
    if(start>=size||start>end)return new Response(null,{status:416,headers:{...headers,"Content-Range":"bytes */"+size}});
    status=206;headers["Content-Range"]="bytes "+start+"-"+end+"/"+size;
  }
  headers["Content-Length"]=String(end-start+1);
  return new Response(request.method==="HEAD"?null:bytes.slice(start,end+1),{status,headers});
}
