const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

function legacyCampaign(env) {
  if (!env.CAMPAIGN_JSON) return null;
  const campaign = JSON.parse(env.CAMPAIGN_JSON);
  const closesAt = Date.parse(campaign.deadline);
  if (!validSlug(campaign.id) || sampleCampaigns.some(({ id }) => campaign.id === id) ||
      ![campaign.title, campaign.artist, campaign.story, campaign.pickup].every((value) => typeof value === "string" && value.trim()) ||
      !Number.isSafeInteger(campaign.price) || campaign.price < 1 || !Number.isFinite(closesAt)) {
    throw new Error("Invalid CAMPAIGN_JSON");
  }
  return { ...campaign, demo: false, closesAt, artistSlug: "legacy", slug: campaign.id, visibility: "listed", reservationOpen: true };
}

function defaults(campaign) {
  if (isIzumiCampaign(campaign)) return { reservation_goal: 35, paid_goal: 25, capacity: 10000, offline_reserved: 0, offline_paid: 0 };
  return { reservation_goal: 15, paid_goal: 12, capacity: 25, offline_reserved: campaign.id === "studio-demo" ? 8 : campaign.demo ? 4 : 0, offline_paid: 0 };
}

async function getSettings(db, campaign) {
  const row = db && await db.prepare("SELECT * FROM campaign_settings WHERE campaign_id = ?").bind(campaign.id).first();
  return row || defaults(campaign);
}

async function getCounts(db, campaign) {
  if (!db || campaign.demo) return { reserved: 0, paid: 0 };
  return db.prepare(`SELECT COALESCE(SUM(quantity), 0) AS reserved,
    COALESCE(SUM(quantity * paid), 0) AS paid FROM reservations WHERE campaign_id = ?`).bind(campaign.id).first();
}

async function publicData(env, campaign) {
  const [settings, counts, payment, lifecycle] = await Promise.all([
    campaign.settings || getSettings(env.DB, campaign),
    campaign.counts || getCounts(env.DB, campaign),
    env.DB && !campaign.demo ? getPaymentSettings(env.DB, campaign) : null,
    env.DB && !campaign.demo ? automationState(env.DB,campaign.id) : null,
  ]);
  const reserved = counts.reserved + settings.offline_reserved;
  const paid = counts.paid + settings.offline_paid;
  const accepting = campaign.demo || bookingOpen(env, campaign);
  const data = {
    campaign: {
      id: campaign.id, artistSlug: campaign.artistSlug, slug: campaign.slug, visibility: campaign.visibility, demo: campaign.demo, title: campaign.title, artist: campaign.artist, story: campaign.story,
      pickup: campaign.pickup, price: campaign.price, deadline: campaign.deadline, reservationStart: campaign.reservationStart || "",
      music: Number.isFinite(Date.parse(campaign.audioAt)) && Date.parse(campaign.audioAt) > Date.now() ? "" : campaign.music,
      eventInfo: campaign.eventInfo, audioAt: campaign.audioAt, releaseUpdate: campaign.releaseUpdate,
      shippingNote: campaign.shippingNote, shippingFee: campaign.shippingFee ?? null,
      image: campaign.image, contact: campaign.contact,
    },
    reservationGoal: settings.reservation_goal, paidGoal: settings.paid_goal,
    capacity: settings.capacity, unlimited: isIzumiCampaign(campaign), guideAfterClose:isIzumiCampaign(campaign), addressAtPayment: false, reserved, paid, accepting: accepting && !lifecycle?.outcome, outcome:lifecycle?.outcome||null, paymentDeadline: payment?.deadline || "",
  };
  return { ...data, reservationMilestone: campaign.demo?null:reservationMilestone(data), status: statusFor(data) };
}


const adminEmail = env => asEmail(env.ADMIN_EMAIL);
async function requestAdminCode(request, env) {
  if (!env.DB || !mailReady(env) || !validEmail(adminEmail(env))) return json({error:"管理者ログインの設定が必要です。"},503);
  const now = Date.now(), db = env.DB;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipKey = await emailDigest(env, ["admin-login", "ip", ip]);
  const globalKey = await emailDigest(env, ["admin-login", "global"]);
  for (const [key, limit] of [[ipKey, 3], [globalKey, 6]]) {
    const result = await throttle(db,key,now,60*60_000,limit).run();
    if (!result.meta.changes) return json({error:"送信回数が上限に達しました。時間をおいてください。"},429);
  }
  const id = crypto.randomUUID(), code = randomCode() + randomCode().slice(0,2);
  const digest = await emailDigest(env, ["admin-code", id, code]);
  await db.batch([
    db.prepare("DELETE FROM admin_challenges WHERE expires_at <= ?").bind(now),
    db.prepare("INSERT INTO admin_challenges(id,digest,expires_at,attempts) VALUES (?,?,?,0)").bind(id,digest,now+10*60_000),
    db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(now)
  ]);
  const sent = await sendMail(env,adminEmail(env),"【touchCD】管理者ログイン認証コード","管理者ログインコード："+code+"\n有効期限は10分です。第三者には教えないでください。", "admin-login/"+id);
  if (!sent) {
    await db.prepare("DELETE FROM admin_challenges WHERE id = ?").bind(id).run();
    return json({error:"認証メールを送信できませんでした。"},503);
  }
  return json({id});
}
const adminCookieName = "__Secure-touchcd_admin";
const adminRememberSeconds = 30 * 24 * 60 * 60;
function adminCookieToken(request) {
  const raw = request.headers.get("Cookie") || "";
  return raw.split(";").map(s=>s.trim()).find(s=>s.startsWith(adminCookieName+"="))?.slice(adminCookieName.length+1) || "";
}
function adminCookie(value, maxAge) {
  return adminCookieName+"="+value+"; Path=/api/; HttpOnly; Secure; SameSite=Strict"+(maxAge===undefined?"":"; Max-Age="+maxAge);
}
function adminCookieResponse(value,cookie) {
  const response=json(value);
  response.headers.append("Set-Cookie",cookie);
  response.headers.set("Cache-Control","no-store");
  return response;
}
async function verifyAdminCode(request,env) {
  if (!env.DB || !mailReady(env) || !validEmail(adminEmail(env))) return json({error:"ログインできません。"},503);
  const body=await readBody(request);
  if (!uuidLike(body?.id) || typeof body.code !== "string" || !/^\d{8}$/.test(body.code)) return json({error:"8桁の認証コードをご確認ください。"},400);
  const db=env.DB,now=Date.now(),digest=await emailDigest(env,["admin-code",body.id,body.code]);
  const token=crypto.randomUUID()+crypto.randomUUID();
  const remember=body.remember===true;
  const expires=now+(remember?adminRememberSeconds*1000:2*60*60_000);
  const sessionDigest=await emailDigest(env,["admin-session",token]);
  const check="id = ? AND expires_at > ? AND attempts < 5";
  const [failed, saved] = await db.batch([
    db.prepare("UPDATE admin_challenges SET attempts = attempts + 1 WHERE "+check+" AND digest <> ?").bind(body.id,now,digest),
    db.prepare("INSERT INTO admin_sessions(digest,expires_at) SELECT ?,? WHERE EXISTS (SELECT 1 FROM admin_challenges WHERE "+check+" AND digest = ?)").bind(sessionDigest,expires,body.id,now,digest),
    db.prepare("DELETE FROM admin_challenges WHERE "+check+" AND digest = ?").bind(body.id,now,digest)
  ]);
  if (!saved.meta.changes) return json({error:"認証コードが違うか期限切れです。"},401);
  return adminCookieResponse({authenticated:true,remember,expiresAt:expires},adminCookie(token,remember?adminRememberSeconds:undefined));
}

async function authorized(request, env) {
  const token = env.ADMIN_TOKEN;
  const header = request.headers.get("Authorization") || "";
  const bearer = header.startsWith("Bearer ") && header.length <= 1024 ? header.slice(7) : "";
  const presented = adminCookieToken(request) || bearer;
  if (env.DB && mailReady(env) && /^[a-f0-9-]{72}$/.test(presented)) {
    const digest = await emailDigest(env, ["admin-session",presented]);
    const session = await env.DB.prepare("SELECT 1 FROM admin_sessions WHERE digest = ? AND expires_at > ?").bind(digest,Date.now()).first();
    if (session) return true;
  }
  if (!bearer || !token || token.length < 24) return false;
  const encoder = new TextEncoder();
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(header.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
  ]);
  let difference = 0;
  const actualBytes = new Uint8Array(actual);
  const expectedBytes = new Uint8Array(expected);
  for (let i = 0; i < actualBytes.length; i++) difference |= actualBytes[i] ^ expectedBytes[i];
  return difference === 0;
}

async function readBody(request, maxBytes = 18000) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let body = "";
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    body += decoder.decode(chunk.value, { stream: true });
  }
  try { return JSON.parse(body + decoder.decode()); } catch { return null; }
}


/* Gift purchase: server-side attribution, signed private edit link, public opaque referral. */
const giftReady=new WeakSet();
async function ensureGift(db){
  if(giftReady.has(db))return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS gift_orders (reservation_id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE, campaign_id TEXT NOT NULL, original_quantity INTEGER NOT NULL, unit_price INTEGER NOT NULL, referral TEXT NOT NULL UNIQUE, reserve_added INTEGER NOT NULL DEFAULT 0, payment_added INTEGER NOT NULL DEFAULT 0, guide_checkout INTEGER NOT NULL DEFAULT 0)").bind(),
    db.prepare("CREATE INDEX IF NOT EXISTS gift_orders_campaign ON gift_orders(campaign_id)").bind()
  ]);
  giftReady.add(db);
}
async function giftOrder(env,c,id,quantity,price){
  await ensureGift(env.DB);
  const referral=(await emailDigest(env,["gift-ref",c.id,id])).slice(0,32);
  await env.DB.prepare("INSERT OR IGNORE INTO gift_orders(reservation_id,campaign_id,original_quantity,unit_price,referral) SELECT id,campaign_id,?,?,? FROM reservations WHERE id=? AND campaign_id=? AND email_verified_at IS NOT NULL").bind(quantity,price,referral,id,c.id).run();
  return referral;
}
function giftShare(c,ref){
  const u=new URL(releasePath(c),stripeOrigin);
  u.searchParams.set("utm_source","gift-"+ref);u.searchParams.set("utm_medium","referral");return u.href;
}
async function giftMaxQuantity(env,c,current){
  if(isIzumiCampaign(c))return 5;
  const [settings,counts]=await Promise.all([getSettings(env.DB,c),getCounts(env.DB,c)]);
  return Math.min(5,Math.max(current,current+settings.capacity-counts.reserved-settings.offline_reserved));
}
async function giftLinks(env,c,id,q,price){
  const ref=await giftOrder(env,c,id,q,price);
  const signature=await emailDigest(env,["gift-edit",c.id,id]);
  return {shareUrl:giftShare(c,ref),editPath:"/gift-reservation/"+id+"/"+signature};
}
async function giftMail(env,c,id,q,price,stage,links){
  const {shareUrl:share,editPath}=links||await giftLinks(env,c,id,q,price);
  const link=stripeOrigin+editPath;
  return ["あなたの好きな音楽を、大切な人にも。","ご友人やご家族へのプレゼントに、もうひとつのtouchCDを贈ってみませんか？",stage==="reserve"?"受付期間中は追加予約ができます（今のお支払いは0円です）。\n追加予約："+link:"決済前の確認画面で個数を増やせます。元の個数のままでも大丈夫です。","追加購入せずに紹介するだけでも応援になります。\n紹介専用URL："+share].join("\n\n");
}
function giftSelect(current,price,shipping,max=5,suggest=0){
  const selected=Number.isInteger(suggest)&&suggest>current&&suggest<=max?suggest:current;
  return '<form method="post"><input type="hidden" name="gift_action" value="increase"><label>購入・予約個数 <select name="quantity">'+Array.from({length:Math.max(1,max-current+1)},(_,i)=>current+i).map(n=>'<option value="'+n+'"'+(n===selected?' selected':'')+'>'+n+'個 ／ '+escaped(amount(n*price+shipping))+'（税込'+(shipping?'・送料込':'')+'）'+(shipping>0&&n>1?' ／ 送料 '+escaped(amount((n-1)*shipping))+'お得':'')+'</option>').join("")+'</select></label><p>現在 '+current+'個。商品代金は '+escaped(amount(price))+'／個。送料は注文ごとに1回。送料のお得額は自宅配送で1個ずつ別注文した場合との比較です。追加購入は任意です。</p><button type="submit" class="primary">個数の変更を確定する（今は0円）</button></form>';
}
const giftCapacity="(?=1 OR (SELECT COALESCE(SUM(quantity),0) FROM reservations WHERE campaign_id=? AND id<>?)+?+COALESCE((SELECT offline_reserved FROM campaign_settings WHERE campaign_id=?),0)<=COALESCE((SELECT capacity FROM campaign_settings WHERE campaign_id=?),?))";
async function giftIncrease(request,env,c,o,phase){
  if(request.headers.get("Origin")!==stripeOrigin)return false;
  const f=await request.formData(),q=Number(f.get("quantity"));
  if(f.get("gift_action")!=="increase"||!Number.isInteger(q)||q<=o.quantity||q>5)return false;
  const db=env.DB,cap=[Number(isIzumiCampaign(c)),c.id,o.reservation_id,q,c.id,c.id,defaults(c).capacity];
  await ensureGift(db);
  const stage=phase==="payment"?"payment_added":"reserve_added";
  const guard=" AND NOT EXISTS(SELECT 1 FROM automation_campaigns WHERE campaign_id=reservations.campaign_id AND outcome IS NOT NULL) AND "+giftCapacity;
  const base="UPDATE reservations SET quantity=? WHERE id=? AND campaign_id=? AND quantity=? AND paid=0 AND email_verified_at IS NOT NULL AND pickup_at IS NULL";
  let statements;
  if(phase==="payment"){
    statements=[
      db.prepare(base+" AND EXISTS(SELECT 1 FROM stripe_orders WHERE reservation_id=reservations.id AND quantity=? AND session_id IS NULL AND session_expires=0 AND generation=0 AND guide_sent_at IS NOT NULL AND deadline>unixepoch() AND payment_intent IS NULL)"+guard).bind(q,o.reservation_id,c.id,o.quantity,o.quantity,...cap),
      db.prepare("UPDATE stripe_orders SET quantity=? WHERE reservation_id=? AND quantity=? AND session_id IS NULL AND session_expires=0 AND generation=0 AND EXISTS(SELECT 1 FROM reservations WHERE id=? AND quantity=? AND paid=0) AND changes()=1").bind(q,o.reservation_id,o.quantity,o.reservation_id,q),
      db.prepare("UPDATE gift_orders SET "+stage+"="+stage+"+? WHERE reservation_id=? AND changes()=1").bind(q-o.quantity,o.reservation_id)
    ];
  }else{
    if(!bookingOpen(env,c)||c.closesAt<=Date.now())return false;
    statements=[
      db.prepare(base+" AND COALESCE(payment_url,'')='' AND NOT EXISTS(SELECT 1 FROM stripe_orders WHERE reservation_id=reservations.id) AND ?>unixepoch('subsec')*1000 AND (?=0 OR EXISTS(SELECT 1 FROM projects WHERE id=reservations.campaign_id AND reservation_open=1 AND visibility<>'draft' AND (julianday(deadline)>julianday('now') OR (?=1 AND deadline='')) AND price=?))"+guard).bind(q,o.reservation_id,c.id,o.quantity,c.closesAt,Number(Boolean(c.managed)),Number(isIzumiCampaign(c)),c.price,...cap),
      db.prepare("UPDATE gift_orders SET "+stage+"="+stage+"+? WHERE reservation_id=? AND changes()=1").bind(q-o.quantity,o.reservation_id)
    ];
  }
  const result=await db.batch(statements);
  return result[0].meta.changes===1;
}
async function giftReservationPage(request,env,id,sig){
  const db=env.DB;
  if(!db||!mailReady(env))return paymentPage(request,"予約確認","現在ご利用いただけません。","",503);
  const r=await db.prepare("SELECT id AS reservation_id,campaign_id,quantity,shipping_fee,paid,payment_url,email_verified_at FROM reservations WHERE id=?").bind(id).first();
  const expected=r&&await emailDigest(env,["gift-edit",r.campaign_id,id]);
  let diff=0;if(expected)for(let i=0;i<64;i++)diff|=expected.charCodeAt(i)^sig.charCodeAt(i);
  if(!r||!expected||diff||!r.email_verified_at)return paymentPage(request,"予約リンク無効","メールをご確認ください。","",404);
  const c=await findCampaign(env,{id:r.campaign_id},true);
  if(!c||c.demo)return paymentPage(request,"予約確認","作品をご確認ください。","",404);
  const ref=await giftOrder(env,c,id,r.quantity,c.price);
  const share='<p>追加購入なしでも応援できます。</p><p><a href="'+escaped(giftShare(c,ref))+'">紹介用作品ページを開く</a></p><p>'+escaped(giftShare(c,ref))+'</p>';
  if(r.paid||r.payment_url||!bookingOpen(env,c)||c.closesAt<=Date.now()||(await automationState(db,c.id))?.outcome)return paymentPage(request,"予約確認","現在は予約個数を変更できません。決済案内またはお問い合わせをご利用ください。",share);
  if(request.method==="POST"){
    if(!await giftIncrease(request,env,c,r,"reserve"))return paymentPage(request,"変更できませんでした","受付状況または個数をご確認ください。",share,409);
    return new Response(null,{status:303,headers:{Location:new URL(request.url).pathname,"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
  }
  if(!["GET","HEAD"].includes(request.method))return paymentPage(request,"操作無効","メールからご確認ください。","",405);
  const max=await giftMaxQuantity(env,c,r.quantity),suggest=Number(new URL(request.url).searchParams.get("suggest"));
  return paymentPage(request,"大切な人にも音楽を","作品："+c.title+" ／ 現在"+r.quantity+"個。追加予約は無料で、商品代金は後日の事前支払いです。",(r.quantity<max?giftSelect(r.quantity,c.price,r.shipping_fee,max,suggest):"<p>現在、追加できる個数はありません。</p>")+share);
}
async function giftReport(db,c){
  await ensureGift(db);await ensureFanFeatures(db);
  const totals=await db.prepare("SELECT COUNT(*) tracked_orders,COALESCE(SUM(r.paid=1 AND g.reserve_added+g.payment_added>0 AND r.quantity>g.original_quantity),0) increased_paid_orders,COALESCE(SUM(CASE WHEN r.paid=1 THEN MIN(g.reserve_added+g.payment_added,MAX(0,r.quantity-g.original_quantity)) ELSE 0 END),0) extra_paid_units,COALESCE(SUM(r.paid=1),0) paid_orders,COALESCE(SUM(g.reserve_added),0) reserve_added_units,COALESCE(SUM(g.payment_added),0) payment_added_units,COALESCE(SUM(CASE WHEN r.paid=1 AND g.guide_checkout=1 THEN r.quantity*g.unit_price+r.shipping_fee ELSE 0 END),0) guide_link_gross_sales FROM gift_orders g JOIN reservations r ON r.id=g.reservation_id WHERE g.campaign_id=?").bind(c.id).first();
  const referred=await db.prepare("SELECT COUNT(*) referral_reservations,COALESCE(SUM(r.quantity),0) referral_units FROM fan_attribution a JOIN reservations r ON r.id=a.reservation_id JOIN gift_orders g ON a.source='gift-'||g.referral AND g.campaign_id=r.campaign_id WHERE r.campaign_id=? AND a.medium='referral' AND r.email_verified_at IS NOT NULL AND r.id<>g.reservation_id").bind(c.id).first();
  return {...totals,...referred,extra_purchase_rate:totals.paid_orders?totals.increased_paid_orders/totals.paid_orders:null};
}

async function reserve(request, env, campaign) {
  if (campaign.demo || !bookingOpen(env, campaign) || (await automationState(env.DB, campaign.id))?.outcome) return json({ error: "現在、予約を受け付けていません。" }, 409);

  const form = await readBody(request);
  const name = typeof form?.name === "string" ? form.name.trim() : "";
  const email = asEmail(form?.email);
  const { quantity, verificationId, code, fulfillment = "pickup" } = form || {};
  const shipping = fulfillment === "shipping";
  const shippingFee = campaign.shippingFee ?? null;
  const postalCode = shipping && typeof form.postalCode === "string" ? form.postalCode.trim().replace("-", "") : "";
  const shippingAddress = shipping && typeof form.shippingAddress === "string" ? form.shippingAddress.trim() : "";
  if (!["pickup", "shipping"].includes(fulfillment) || (shipping &&
      (shippingFee === null || !/^\d{7}$/.test(postalCode) || !shippingAddress || shippingAddress.length > 240 || /[\x00-\x1f\x7f]/.test(shippingAddress)))) {
    return json({ error: "受取方法と、配送先の郵便番号・住所をご確認ください。" }, 400);
  }
  if (shipping && form.shippingFee !== shippingFee) {
    return json({ error: "送料が更新されました。ページを開き直してください。" }, 409);
  }
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) || !validEmail(email) ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 5 || form?.consent !== true) {
    return json({ error: "入力内容と連絡先の利用への同意をご確認ください。" }, 400);
  }
  if (!uuidLike(verificationId) || typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return json({ error: "メールで受け取った6桁の認証コードを入力してください。" }, 400);
  }
  if (form.price !== campaign.price) return json({ error: "価格が更新されました。ページを開き直してください。" }, 409);

  const db = env.DB;
  const time = new Date().toISOString();
  const digest = await emailDigest(env, [campaign.id, verificationId, email, code]);
  const id = crypto.randomUUID();
  const attempt = db.prepare(`
    UPDATE email_verifications SET attempts = attempts + 1 WHERE id = ? AND campaign_id = ? AND email = ?
      AND expires_at > unixepoch('subsec') * 1000 AND attempts < 5 AND digest <> ?
  `).bind(verificationId, campaign.id, email, digest);
  const insert = db.prepare(`
    INSERT INTO reservations (id, campaign_id, name, email, quantity, created_at, email_verified_at,
      fulfillment, shipping_fee, postal_code, shipping_address)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM email_verifications WHERE id = ? AND campaign_id = ? AND email = ? AND digest = ?
      AND expires_at > unixepoch('subsec') * 1000 AND attempts < 5)
    AND NOT EXISTS (SELECT 1 FROM automation_campaigns WHERE campaign_id = ? AND outcome IS NOT NULL)
    AND ? > unixepoch('subsec') * 1000 AND (? = 0 OR EXISTS (
      SELECT 1 FROM projects WHERE id = ? AND reservation_open = 1 AND visibility <> 'draft'
      AND (julianday(deadline) > julianday('now') OR (? = 1 AND deadline = '')) AND price = ? AND (? = 0 OR shipping_fee = ?)
    )) AND (? = 1 OR
      (SELECT COALESCE(SUM(quantity), 0) FROM reservations WHERE campaign_id = ?) + ? +
      COALESCE((SELECT offline_reserved FROM campaign_settings WHERE campaign_id = ?), 0) <=
      COALESCE((SELECT capacity FROM campaign_settings WHERE campaign_id = ?), ?))
    ON CONFLICT(campaign_id, email) DO NOTHING
  `).bind(id, campaign.id, name, email, quantity, time, time, fulfillment, shipping ? shippingFee : 0, postalCode, shippingAddress,
    verificationId, campaign.id, email, digest, campaign.id, campaign.closesAt, Number(Boolean(campaign.managed)), campaign.id, Number(isIzumiCampaign(campaign)), campaign.price,
    Number(shipping), shippingFee, Number(isIzumiCampaign(campaign)),
    campaign.id, quantity, campaign.id, campaign.id, defaults(campaign).capacity);
  const consume = db.prepare("DELETE FROM email_verifications WHERE id = ? AND EXISTS (SELECT 1 FROM reservations WHERE id = ?)")
    .bind(verificationId, id);
  await ensureFanFeatures(db);
  const [source,medium] = await growthSource(db,campaign,form.attribution,email);
  const attribution = db.prepare("INSERT INTO fan_attribution SELECT id,?,? FROM reservations WHERE id=?").bind(source,medium,id);
  const [, saved] = await db.batch([attempt, insert, consume, attribution]);
  if (!saved.meta.changes) {
    const verification = await db.prepare("SELECT attempts, expires_at, digest FROM email_verifications WHERE id = ? AND campaign_id = ? AND email = ?")
      .bind(verificationId, campaign.id, email).first();
    if (!verification || verification.expires_at <= Date.now() || verification.attempts >= 5 || verification.digest !== digest) {
      return json({ error: "認証コードが違うか、期限が切れています。最新のメールをご確認ください。" }, 422);
    }
    return json({ error: "受付が終了したか、同じメールアドレスで受付済みです。変更の際はお問い合わせください。" }, 409);
  }
  try{await recordFunnel(db,campaign,form.attribution?.visitor,"reserve_complete");}catch{}
  await recordSiteOutcome(db,"reservation_confirmed",campaign.id,quantity);
  let gift=null,giftNote="";try{gift=await giftLinks(env,campaign,id,quantity,campaign.price);gift.unitPrice=campaign.price;gift.shippingFee=shipping?campaign.shippingFee:0;gift.maxQuantity=await giftMaxQuantity(env,campaign,quantity);giftNote=await giftMail(env,campaign,id,quantity,campaign.price,"reserve",gift);}catch(e){console.warn("gift mail unavailable");giftNote="あなたの好きな音楽を、大切な人にも。ご友人やご家族へのプレゼントや作品の紹介で応援していただけます。予約確認画面から個数の追加・紹介リンクをご確認ください。";}
  const confirmationSent = await sendMail(env,email,"【touchCD】無料予約完了", [name+" 様","無料予約を受け付けました。現時点のお支払いは0円です。","作品："+campaign.title,"予約番号："+id.slice(0,8).toUpperCase(),"予約個数："+quantity+"個",giftNote,"受取方法："+(shipping?"自宅配送":"会場受取"),"商品代金は受取方法にかかわらず事前支払いです。会場での商品代金の支払いはできません。会場受取の場合は当日、支払い完了メールをご提示ください。",isIzumiCampaign(campaign)?"予約目標を満たした場合は、無料予約の締切後にこのメールアドレスへ支払い案内を送ります。":"成立条件を満たした場合は、このメールアドレスに支払い案内を送ります。","無料予約のキャンセルは予約ページからメール認証で行えます。","予約ページ："+new URL(releasePath(campaign),request.url).href].filter(Boolean).join("\n\n"),"reservation-confirmation/"+id);
  return json({ id, confirmationSent, gift, fanToken: await emailDigest(env,["fan-message",campaign.id,id]) }, 201);
}

async function cancelReservation(request, env, campaign) {
  if (campaign.demo || !env.DB || !mailReady(env)) return json({ error: "現在キャンセル手続きを利用できません。お問い合わせください。" }, 503);
  const body = await readBody(request);
  const email = asEmail(body?.email);
  const { verificationId, code } = body || {};
  if (!validEmail(email) || !uuidLike(verificationId) || typeof code !== "string" || !/^\d{6}$/.test(code)) return json({ error: "メールアドレスと6桁の認証コードをご確認ください。" }, 400);
  const db = env.DB;
  const digest = await emailDigest(env, ["cancel", campaign.id, verificationId, email, code]);
  const check = "id = ? AND campaign_id = ? AND email = ? AND expires_at > unixepoch('subsec') * 1000 AND attempts < 5";
  const args = [verificationId, campaign.id, email];
  const attempt = db.prepare("UPDATE email_verifications SET attempts = attempts + 1 WHERE " + check + " AND digest <> ?").bind(...args, digest);
  const remove = db.prepare("DELETE FROM reservations WHERE campaign_id = ? AND email = ? AND paid = 0 AND COALESCE(payment_url, '') = '' AND paid_receipt_id IS NULL AND pickup_at IS NULL AND NOT EXISTS (SELECT 1 FROM payment_receipts WHERE reservation_id = reservations.id) AND NOT EXISTS (SELECT 1 FROM stripe_orders WHERE reservation_id = reservations.id) AND NOT EXISTS (SELECT 1 FROM automation_campaigns WHERE campaign_id = reservations.campaign_id AND outcome IS NOT NULL) AND EXISTS (SELECT 1 FROM email_verifications WHERE " + check + " AND digest = ?)").bind(campaign.id, email, ...args, digest);
  const consume = db.prepare("DELETE FROM email_verifications WHERE " + check + " AND digest = ?").bind(...args, digest);
  const [, removed, verified] = await db.batch([attempt, remove, consume]);
  if (!verified.meta.changes) return json({ error: "認証コードが違うか、期限が切れています。最新のメールをご確認ください。" }, 422);
  if (!removed.meta.changes) return json({ error: "キャンセル可能な無料予約がありません。決済案内の準備後で未払いの場合はお問い合わせください。" }, 409);
  const confirmationSent = await sendMail(env,email,"【touchCD】無料予約キャンセル完了","作品："+campaign.title+"\n無料予約をキャンセルしました。お支払いは発生していません。","reservation-cancel/"+verificationId);
  return json({ cancelled: true, confirmationSent });
}

async function lookupReservations(request, env, campaign) {
  if (campaign.demo || !env.DB || !mailReady(env)) return json({error:"現在予約確認を利用できません。"},503);
  const body=await readBody(request),email=asEmail(body?.email),{verificationId,code}=body||{};
  if(!validEmail(email)||!uuidLike(verificationId)||typeof code!=="string"||!/^\d{6}$/.test(code))return json({error:"メールアドレスと6桁の認証コードをご確認ください。"},400);
  const db=env.DB,digest=await emailDigest(env,["lookup",campaign.id,verificationId,email,code]);
  const check="id = ? AND campaign_id = ? AND email = ? AND expires_at > unixepoch('subsec') * 1000 AND attempts < 5";
  const args=[verificationId,campaign.id,email];
  const attempt=db.prepare("UPDATE email_verifications SET attempts=attempts+1 WHERE "+check+" AND digest<>?").bind(...args,digest);
  const select=db.prepare("SELECT r.id,r.payment_url,r.quantity,r.paid,r.fulfillment,r.shipping_fee,r.pickup_at,o.unit_price,o.deadline,o.token,o.guide_sent_at,f.status AS refund_status,a.outcome,d.status AS delivery_change_status,d.deadline AS delivery_deadline,d.token AS delivery_token,d.sent_at AS delivery_sent_at FROM reservations r LEFT JOIN stripe_orders o ON o.reservation_id=r.id LEFT JOIN automation_refunds f ON f.reservation_id=r.id LEFT JOIN automation_campaigns a ON a.campaign_id=r.campaign_id LEFT JOIN delivery_changes d ON d.reservation_id=r.id WHERE r.campaign_id=? AND r.email=? AND EXISTS (SELECT 1 FROM email_verifications WHERE "+check+" AND digest=?) ORDER BY r.created_at DESC LIMIT 100").bind(campaign.id,email,...args,digest);
  const consume=db.prepare("DELETE FROM email_verifications WHERE "+check+" AND digest=?").bind(...args,digest);
  const [,rows,verified]=await db.batch([attempt,select,consume]);
  if(!verified.meta.changes)return json({error:"認証コードが違うか、有効期限が切れています。"},422);
  const now=Date.now()/1000;
  return json({reservations:await Promise.all(rows.results.map(async r=>{
    const eligible=!r.outcome&&!r.paid&&stripeReady(env)&&r.guide_sent_at&&r.deadline>now&&/^[a-f0-9-]{72}$/.test(r.token||"");
    let gift=null;try{if(r.outcome!=="failed"){gift=await giftLinks(env,campaign,r.id,r.quantity,r.unit_price??campaign.price);gift.unitPrice=r.unit_price??campaign.price;gift.shippingFee=r.shipping_fee;gift.maxQuantity=await giftMaxQuantity(env,campaign,r.quantity);if(r.paid||r.payment_url||r.outcome||!bookingOpen(env,campaign)||r.quantity>=5)gift.editPath=null;}}catch{console.warn("gift lookup unavailable");}
    return {gift,quantity:r.quantity,fulfillment:r.fulfillment,paid:Boolean(r.paid),received:Boolean(r.pickup_at),total:r.unit_price==null?null:r.unit_price*r.quantity+r.shipping_fee,deadline:r.deadline?new Date(r.deadline*1000).toISOString():null,deliveryChangeStatus:r.delivery_change_status||null,deliveryPaymentPath:r.paid&&r.delivery_change_status==="issued"&&r.delivery_sent_at&&r.delivery_deadline>now&&/^[a-f0-9-]{72}$/.test(r.delivery_token||"")?"/delivery-payment/"+r.delivery_token:null,status:r.refund_status==="succeeded"?"返金済み":r.outcome==="failed"?(r.paid?"製造不成立・返金対応中":"製造不成立"):r.paid?(r.pickup_at?(r.fulfillment==="shipping"?"発送済み":"受取済み"):"入金済み"):r.deadline&&r.deadline<=now?"支払期限終了":eligible?"お支払い受付中":"支払い案内待ち",paymentPath:eligible?"/payment/"+r.token:null};
  }))});
}

async function saveSettings(request, db, campaign) {
  const body = await readBody(request);
  const goal = body?.reservation_goal;
  const paidGoal = body?.paid_goal;
  const capacity = body?.capacity;
  const offlineReserved = body?.offline_reserved;
  const offlinePaid = body?.offline_paid;
  if (![goal, paidGoal, capacity, offlineReserved, offlinePaid].every(Number.isInteger) ||
      paidGoal < 1 || goal < paidGoal || capacity < goal || capacity > 10000 ||
      offlinePaid < 0 || offlineReserved < offlinePaid || offlineReserved > capacity) {
    return json({ error: "入金目標 ≤ 無料予約目標 ≤ 予約上限の順に設定してください。外部入金数は外部予約数以下にしてください。" }, 400);
  }
  const result = await db.prepare(`
    INSERT INTO campaign_settings (campaign_id, reservation_goal, paid_goal, capacity, offline_reserved, offline_paid)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE ? = 1 OR (SELECT COALESCE(SUM(quantity), 0) FROM reservations WHERE campaign_id = ?) + ? <= ?
    ON CONFLICT(campaign_id) DO UPDATE SET reservation_goal = excluded.reservation_goal,
      paid_goal = excluded.paid_goal, capacity = excluded.capacity, offline_reserved = excluded.offline_reserved,
      offline_paid = excluded.offline_paid
  `).bind(campaign.id, goal, paidGoal, capacity, offlineReserved, offlinePaid, Number(isIzumiCampaign(campaign)), campaign.id, offlineReserved, capacity).run();
  return result.meta.changes ? json({ saved: true }) : json({ error: "既存の予約数を下回る上限には変更できません。" }, 409);
}

async function editReservation(request, env, campaign, verifiedStripe = false) {
  const body = await readBody(request);
  const { id, quantity, paid } = body || {};
  if (!uuidLike(id) || !Number.isInteger(quantity) || quantity < 1 || quantity > 5 || typeof paid !== "boolean") {
    return json({ error: "予約内容をご確認ください。" }, 400);
  }
  const db = env.DB;
  const entry = await db.prepare("SELECT name, fulfillment, shipping_fee FROM reservations WHERE id = ? AND campaign_id = ?").bind(id, campaign.id).first();
  if (!entry) return json({ error: "予約が見つかりません。" }, 404);
  const receiptId = crypto.randomUUID();
  const updated = db.prepare(`
    UPDATE reservations SET quantity = ?, paid = ?, payment_url = CASE WHEN quantity = ? THEN payment_url ELSE '' END, paid_receipt_id = CASE
      WHEN ? = 0 THEN NULL
      WHEN email_verified_at IS NOT NULL THEN COALESCE(paid_receipt_id, ?)
      ELSE NULL END
    WHERE campaign_id = ? AND id = ? AND pickup_at IS NULL AND (NOT EXISTS (SELECT 1 FROM stripe_orders WHERE reservation_id = reservations.id) OR ? = 1) AND (paid = 0 OR ? = 0 OR quantity = ?) AND (? = 1 OR
      (SELECT COALESCE(SUM(quantity), 0) FROM reservations WHERE campaign_id = ? AND id <> ?) + ? +
      COALESCE((SELECT offline_reserved FROM campaign_settings WHERE campaign_id = ?), 0) <=
      COALESCE((SELECT capacity FROM campaign_settings WHERE campaign_id = ?), ?))
  `).bind(quantity, Number(paid), quantity, Number(paid), receiptId, campaign.id, id, Number(verifiedStripe), Number(paid), quantity, Number(isIzumiCampaign(campaign)),
    campaign.id, id, quantity, campaign.id, campaign.id, defaults(campaign).capacity);
  const allocate = db.prepare(`
    INSERT INTO pickup_numbers (reservation_id, campaign_id, number)
    SELECT r.id, r.campaign_id, COALESCE((SELECT MAX(n.number) FROM pickup_numbers n WHERE n.campaign_id = r.campaign_id), 0) + 1
    FROM reservations r WHERE r.id = ? AND r.campaign_id = ? AND r.paid = 1 AND r.fulfillment = 'pickup'
    AND r.paid_receipt_id = ?
    ON CONFLICT(reservation_id) DO NOTHING
  `).bind(id, campaign.id, receiptId);
  const queued = db.prepare(`
    INSERT INTO payment_receipts (id, reservation_id, message, created_at)
    SELECT ?, r.id, CASE WHEN r.fulfillment = 'pickup' THEN REPLACE(?, '受取コード：__TOUCHCD_PICKUP_NUMBER__', '受取コード：' || CAST(n.number AS TEXT)) ELSE ? END, ?
    FROM reservations r LEFT JOIN pickup_numbers n ON n.reservation_id = r.id
    WHERE r.id = ? AND r.campaign_id = ? AND r.paid_receipt_id = ?
  `).bind(receiptId, receiptText(campaign, quantity, "__TOUCHCD_PICKUP_NUMBER__", entry), receiptText(campaign, quantity, "", entry), Date.now(), id, campaign.id, receiptId);
  const [result] = await db.batch([updated, allocate, queued]);
  if (!result.meta.changes) return json({ error: "受取済み、上限超過、または入金済みの個数変更に該当します。" }, 409);
  const receipt = paid ? await deliverReceipt(env, campaign, id) : "unavailable";
  return json({ saved: true, receipt });
}

const mediaTypes = {
  "/": "text/html; charset=utf-8",
  "/manage": "text/html; charset=utf-8",
  "/site.css": "text/css; charset=utf-8",
  "/app.js": "text/javascript; charset=utf-8",
  "/consultation": "text/html; charset=utf-8",
  "/consultation.css": "text/css; charset=utf-8",
  "/consultation.js": "text/javascript; charset=utf-8",
  "/mockup.js": "text/javascript; charset=utf-8",
  "/consultation-attachments.js": "text/javascript; charset=utf-8",
  "/touchcd-studio-front.webp": "image/webp",
  "/touchcd-studio-removed.webp": "image/webp",
  "/touchcd-music-site-example.webp": "image/webp",
  "/touchcd-studio-back.webp": "image/webp",
  "/touchcd-studio-open.webp": "image/webp",
  "/touchcd-studio-both.webp": "image/webp",
  "/touchcd-jazz-front.webp": "image/webp",
  "/izumi-wada-live.webp": "image/webp",
  "/izumi-jazz-live-flyer.webp": "image/webp",
  "/touchcd-jazz-back.webp": "image/webp",
  "/touchcd-jazz-open.webp": "image/webp",
  "/touchcd-jazz-both.webp": "image/webp",
  "/touchcd-reference-open.webp": "image/webp",
  "/touchcd-reference-front.webp": "image/webp",
  "/manage.js": "text/javascript; charset=utf-8",
  "/cd-keychain.webp": "image/webp",
  "/low-frequency.webp": "image/webp",
};


/* Site-wide first-party analytics; only anonymous, allowlisted events. */
const siteAnalyticsClient = "(function(){\n  \"use strict\";\n  const qa=new URLSearchParams(location.search).get(\"tc_analytics_qa\")===\"v2\";\n  if(!qa&&(navigator.globalPrivacyControl||navigator.doNotTrack===\"1\"||window.doNotTrack===\"1\"||navigator.webdriver))return;\n  const cleanPath=p=>{p=p.replace(/\\/+$/,\"\")||\"/\";return /^\\/(?:about|guide|for-artists|consultation|tokushoho|pickup-example)$/.test(p)||p===\"/\"||/^\\/(?:works|artists)\\/[a-z0-9-]{1,80}(?:\\/[a-z0-9-]{1,80}){0,2}$/.test(p)||/^\\/fan\\/music\\/[a-z0-9-]{1,80}\\/[a-z0-9-]{1,80}$/.test(p)?p:null;};\n  const page=cleanPath(location.pathname);if(!page)return;\n  const id=()=>crypto.randomUUID();const view=qa?\"cdfa6b7a-3822-4eb7-8e6e-acd6a28a416f\":id(),now=Date.now();let session,source,link=\"\";\n  const channel=v=>{v=(v||\"\").toLowerCase();return /instagram|^ig$/.test(v)?\"instagram\":/facebook|^fb$/.test(v)?\"facebook\":/twitter|^x$|t\\.co/.test(v)?\"x\":/google|bing|yahoo/.test(v)?\"search\":/line/.test(v)?\"line\":/email|mail/.test(v)?\"email\":/youtube/.test(v)?\"youtube\":/tiktok/.test(v)?\"tiktok\":/^fan-|referral/.test(v)?\"fan_referral\":/qr/.test(v)?\"qr\":/dm/.test(v)?\"dm\":v?\"other\":\"direct\";};\n  const q=new URLSearchParams(location.search);let ref=\"\";try{const u=new URL(document.referrer);if(u.origin!==location.origin)ref=u.hostname;}catch{}\n  source=channel(q.get(\"utm_source\")||ref);const med=(q.get(\"utm_medium\")||\"\").toLowerCase();let medium=/paid|cpc|ads/.test(med)?\"paid\":/organic|social/.test(med)?\"organic\":/dm|message/.test(med)?\"dm\":/email/.test(med)?\"email\":/qr/.test(med)?\"qr\":\"unknown\";\n  const tags=new URLSearchParams();for(const k of [\"utm_source\",\"utm_medium\",\"utm_campaign\",\"utm_content\",\"utm_term\"]){const val=q.get(k)||\"\";if(/^[a-z0-9_-]{1,80}$/i.test(val)&&!/^fan-/i.test(val))tags.set(k,val);}\n  const tagged=tags.has(\"utm_source\")||tags.has(\"utm_campaign\");const entry=tagged?page+\"?\"+tags.toString():\"\";\n  try{const prior=JSON.parse(sessionStorage.getItem(\"touchcd_analytics_v1\")||\"null\");if(prior&&now-prior.at<1800000&&/^[a-f0-9-]{36}$/.test(prior.id)&&(!tagged||entry===prior.link)){session=prior.id;source=prior.source;medium=prior.medium;link=prior.link||\"\";}else{session=id();link=entry;}sessionStorage.setItem(\"touchcd_analytics_v1\",JSON.stringify({id:session,source,medium,link,at:now}));}catch{session=id();link=entry;}\n  if(qa){session=\"1ce1f265-2f4a-4a49-8d6b-a46f7349a4db\";source=\"qa\";medium=\"unknown\";link=\"\";}\n  const sent=new Set(),device=matchMedia(\"(max-width: 767px)\").matches?\"mobile\":\"desktop\";let active=0,last=performance.now();\n  function track(event,detail=\"\"){const key=event+\"|\"+detail;if(sent.has(key)||sent.size>=90)return;sent.add(key);if(!qa){try{sessionStorage.setItem(\"touchcd_analytics_v1\",JSON.stringify({id:session,source,medium,link,at:Date.now()}));}catch{}};const body=JSON.stringify({session,view,page,event,detail,source,medium,device,link});const send=(attempt=0)=>fetch(\"/api/site-analytics\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body,keepalive:true,credentials:\"omit\"}).then(r=>{if(qa&&event===\"page_view\"){let m=document.getElementById(\"touchcd-analytics-qa\");if(!m){m=document.createElement(\"output\");m.id=\"touchcd-analytics-qa\";document.body.append(m);}m.textContent=String(r.status);}if(!r.ok&&r.status>=500&&attempt===0)setTimeout(()=>send(1),1500);}).catch(()=>{if(attempt===0)setTimeout(()=>send(1),1500);});send();}\n  track(\"page_view\");\n  if(qa)return;\n  function depth(){const max=document.documentElement.scrollHeight-innerHeight;if(max<100)return;const p=scrollY/max;for(const n of [25,50,75,90])if(p>=n/100)track(\"scroll\",String(n));}\n  addEventListener(\"scroll\",depth,{passive:true});addEventListener(\"resize\",depth,{passive:true});\n  function tick(){const t=performance.now();if(document.visibilityState===\"visible\")active+=Math.min(1500,t-last);last=t;for(const n of [10,30,60,120,300])if(active>=n*1000)track(\"stay\",String(n));}\n  setInterval(tick,1000);document.addEventListener(\"visibilitychange\",()=>{last=performance.now();});\n  const groups=[\"service\",\"music-example\",\"plans\",\"flow\",\"profit\",\"production-examples\",\"diagnosis\",\"mockup\",\"contact\",\"faq\",\"artist-start\",\"artist-consultation\",\"artist-questions\",\"reservation-feedback\",\"izumi-order\",\"releases\",\"about-touchcd\",\"product-examples\"];\n  if(\"IntersectionObserver\" in window){const observer=new IntersectionObserver(entries=>entries.forEach(e=>{if(e.isIntersecting){track(\"section_view\",e.target.id);observer.unobserve(e.target);}}),{rootMargin:\"0px 0px -20% 0px\",threshold:0.05});for(const key of groups){const el=document.getElementById(key);if(el)observer.observe(el);}}\n  document.addEventListener(\"click\",e=>{const a=e.target.closest?.(\"a[href]\");if(a){try{const u=new URL(a.href);if(u.origin===location.origin){const p=cleanPath(u.pathname);const anchor=u.hash.slice(1);if(p)track(\"link_click\",p+(groups.includes(anchor)?\"#\"+anchor:\"\"));if(p===\"/consultation\"||anchor===\"contact\")track(\"consult_cta\");if(anchor===\"izumi-order\"||/\\/reserve$/.test(p||\"\"))track(\"reserve_cta\");}else if(/^https?:$/.test(u.protocol))track(\"outbound\",channel(u.hostname));}catch{}}\n    const b=e.target.closest?.(\"button\");if(!b)return;if(b.id===\"apply\")track(\"diagnosis_complete\");if(b.id===\"nextStep\"||b.classList.contains(\"stepnav\"))setTimeout(()=>{const idx=[...document.querySelectorAll(\".quizstep\")].findIndex(x=>!x.hidden);if(idx>=0)track(\"diagnosis_step\",String(idx+1));},0);if(b.matches(\"[data-quantity]\"))track(\"calculator_use\");if(b.id===\"emailConsultation\")track(\"consult_cta\");\n  },true);\n  document.addEventListener(\"change\",e=>{const el=e.target;if(el.closest?.(\"#profit\"))track(\"calculator_use\");if(el.closest?.(\"#mockup\"))track(\"mockup_use\");if(el.closest?.(\"#quiz\"))track(\"diagnosis_start\");},true);\n  document.addEventListener(\"focusin\",e=>{const el=e.target;if(el.closest?.(\"#consultationForm\")&&el.matches(\"input,textarea,select\"))track(\"consult_start\");if(el.closest?.(\"#booking-form\")&&el.matches(\"input,textarea,select\"))track(\"reserve_start\");},true);\n  document.addEventListener(\"submit\",e=>{if(e.target.id===\"consultationForm\")track(\"consult_submit\");else if(e.target.id===\"booking-form\")track(\"reserve_submit\");else if(e.target.id===\"verification-form\")track(\"reserve_verify\");},true);\n  document.addEventListener(\"toggle\",e=>{const el=e.target;if(el.tagName!==\"DETAILS\"||!el.open)return;if(el.id===\"detailPlanner\")track(\"diagnosis_start\");if(el.id===\"mockupFold\")track(\"mockup_start\");if(el.closest(\"#faq,#artist-questions,.fan-faq\")){const list=[...document.querySelectorAll(\"#faq details,#artist-questions details,.fan-faq details\")];const i=list.indexOf(el);if(i>=0)track(\"faq_open\",String(i+1));}},true);\n  document.addEventListener(\"play\",e=>{if(e.target.matches?.(\"audio,video\"))track(\"media_play\");},true);\n  document.addEventListener(\"invalid\",e=>{if(e.target.closest?.(\"#consultationForm\"))track(\"consult_invalid\");if(e.target.closest?.(\"#booking-form,#verification-form\"))track(\"reserve_invalid\");},true);\n  const booking=document.getElementById(\"booking-dialog\");if(booking)new MutationObserver(()=>{if(booking.open)track(\"reserve_open\");}).observe(booking,{attributes:true,attributeFilter:[\"open\"]});\n  const done=document.getElementById(\"booking-success\");if(done)new MutationObserver(()=>{if(!done.hidden)track(\"reserve_success_client\");}).observe(done,{attributes:true,attributeFilter:[\"hidden\"]});\n  const status=document.getElementById(\"consultationStatus\");if(status)new MutationObserver(()=>{if(status.dataset.state===\"success\")track(\"consult_success\");else if(status.dataset.state===\"error\")track(\"consult_error\");}).observe(status,{attributes:true,attributeFilter:[\"data-state\"]});\n})();";
const siteAnalyticsDashboard = "(function(){\n  const q=id=>document.getElementById(id);const status=q(\"status\"),days=q(\"days\");function table(id,rows,keys){const body=q(id);body.replaceChildren();for(const row of rows){const tr=document.createElement(\"tr\");for(const key of keys){const td=document.createElement(\"td\");td.textContent=row[key]??\"\";tr.append(td);}body.append(tr);}}\n  const linkFilter=q(\"link-filter\"),linkDate=q(\"link-date\");let linkData=null;\n  linkDate.value=new Date(Date.now()+9*3600000).toISOString().slice(0,10);\n  const linkKey=x=>JSON.stringify([x.link,x.source,x.medium]);\n  const linkLabel=x=>(x.link?\"https://touchcd-crowdfunding.com\"+x.link:\"URL未特定\")+\" ／ \"+x.source+\" / \"+x.medium;\n  function renderLinks(){if(!linkData)return;const selected=linkFilter.value;for(const [id,rows] of [[\"link-daily\",linkData.linkDaily],[\"link-hourly\",linkData.linkHourly]]){let filtered=(rows||[]).filter(x=>!selected||linkKey(x)===selected);if(id===\"link-hourly\"&&selected){const data=new Map(filtered.map(x=>[x.bucket,x]));const [link,source,medium]=JSON.parse(selected);filtered=Array.from({length:24},(_,h)=>{const bucket=linkData.linkDate+\" \"+String(h).padStart(2,\"0\")+\":00\";return data.get(bucket)||{bucket,link,source,medium,views:0,sessions:0,completions:0,consultations:0};});}table(id,filtered.map(x=>({...x,label:linkLabel(x)})),[\"bucket\",\"label\",\"views\",\"sessions\",\"completions\",\"consultations\"]);}}\n  function updateLinks(d){const current=linkFilter.value;linkData=d;linkFilter.replaceChildren(new Option(\"すべての集客URL・流入元\",\"\"));const unique=new Map();for(const x of [...(d.linkDaily||[]),...(d.linkHourly||[])])unique.set(linkKey(x),linkLabel(x));for(const [key,label] of unique)linkFilter.add(new Option(label,key));if(unique.has(current))linkFilter.value=current;linkDate.value=d.linkDate;q(\"links-csv\").href=\"/api/manage/site-analytics?days=\"+days.value+\"&date=\"+encodeURIComponent(linkDate.value)+\"&format=links_csv\";renderLinks();}\n  linkFilter.addEventListener(\"change\",renderLinks);linkDate.addEventListener(\"change\",load);\n  async function load(){status.textContent=\"集計中…\";try{const res=await fetch(\"/api/manage/site-analytics?days=\"+days.value+\"&date=\"+encodeURIComponent(linkDate.value));if(res.status===401){status.textContent=\"管理画面でログインしてください。\";return;}if(!res.ok)throw Error();const d=await res.json();updateLinks(d);q(\"totals\").textContent=`ページ閲覧 ${d.total.views} 回 ／ セッション ${d.total.sessions} ／ 相談受付成功 ${d.outcomes.filter(x=>x.event===\"consultation_confirmed\").reduce((a,x)=>a+x.count,0)} 件（サーバー確認済み）`;table(\"pages\",d.pages.map(x=>({...x,exitRate:x.views?Math.round(1000*x.exits/x.views)/10+\"%\":\"—\",engagedRate:x.views?Math.round(1000*x.engaged/x.views)/10+\"%\":\"—\"})),[\"page\",\"views\",\"sessions\",\"entries\",\"exits\",\"exitRate\",\"engaged\",\"engagedRate\",\"scroll90\"]);const labels={artist:\"アーティスト獲得\",consult:\"相談（全流入）\",reservation:\"作品予約\"};const base={};table(\"funnels\",d.funnels.map(x=>{if(x.step===1)base[x.funnel]=x.sessions;return {...x,funnel:labels[x.funnel]||x.funnel,rate:base[x.funnel]?Math.round(1000*x.sessions/base[x.funnel])/10+\"%\":\"—\"};}),[\"funnel\",\"step\",\"label\",\"sessions\",\"rate\"]);table(\"transitions\",d.transitions,[\"page\",\"next_page\",\"count\",\"sessions\"]);table(\"sources\",d.sources,[\"source\",\"medium\",\"sessions\",\"views\",\"consultations\"]);table(\"events\",d.events,[\"page\",\"event\",\"detail\",\"count\",\"sessions\"]);table(\"daily\",d.daily,[\"day\",\"views\",\"sessions\",\"consultations\"]);table(\"devices\",d.devices,[\"device\",\"views\",\"sessions\"]);table(\"legacy\",d.legacy,[\"campaign_id\",\"event\",\"sessions\"]);table(\"outcomes\",d.outcomes,[\"event\",\"campaign\",\"count\",\"quantity\"]);table(\"reservations\",d.reservations,[\"campaign_id\",\"people\",\"quantity\",\"paid_quantity\"]);q(\"csv\").href=\"/api/manage/site-analytics?days=\"+days.value+\"&format=csv\";status.textContent=\"集計完了。セッション単位の推計です。同じ人の別端末・別タブは区別されます。\";}catch{status.textContent=\"集計を取得できませんでした。\";}}\n  days.addEventListener(\"change\",load);q(\"reload\").addEventListener(\"click\",load);load();\n})();";
const siteAnalyticsPaths = p => typeof p==="string" && p.length<=220 && (/^\/(?:about|guide|for-artists|consultation|tokushoho|pickup-example)$/.test(p)||p==="/"||/^\/(?:works|artists)\/[a-z0-9-]{1,80}(?:\/[a-z0-9-]{1,80}){0,2}$/.test(p)||/^\/fan\/music\/[a-z0-9-]{1,80}\/[a-z0-9-]{1,80}$/.test(p));
const siteAnalyticsEvents = new Set(["page_view","scroll","stay","section_view","link_click","outbound","consult_cta","reserve_cta","calculator_use","mockup_use","mockup_start","diagnosis_start","diagnosis_step","diagnosis_complete","consult_start","consult_submit","consult_success","consult_error","reserve_submit","reserve_open","reserve_start","reserve_verify","reserve_invalid","reserve_success_client","consult_invalid","faq_open","media_play"]);
const siteAnalyticsSections = new Set(["service","music-example","plans","flow","profit","production-examples","diagnosis","mockup","contact","faq","artist-start","artist-consultation","artist-questions","reservation-feedback","izumi-order","releases","about-touchcd","product-examples"]);
const siteAnalyticsSources = new Set(["instagram","facebook","x","search","line","email","youtube","tiktok","fan_referral","qr","dm","other","direct","qa"]);
const siteAnalyticsMediums = new Set(["paid","organic","dm","email","qr","unknown"]);
const siteAnalyticsReady=new WeakSet();
async function ensureSiteAnalytics(db){
  if(siteAnalyticsReady.has(db))return;
  await db.batch([db.prepare("CREATE TABLE IF NOT EXISTS site_analytics_events (session TEXT NOT NULL, view TEXT NOT NULL, page TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL, source TEXT NOT NULL, medium TEXT NOT NULL, device TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(view,event,detail))"),db.prepare("CREATE INDEX IF NOT EXISTS site_analytics_time ON site_analytics_events(created_at)"),db.prepare("CREATE INDEX IF NOT EXISTS site_analytics_session ON site_analytics_events(session,created_at)"),db.prepare("CREATE TABLE IF NOT EXISTS site_analytics_outcomes (id TEXT PRIMARY KEY, event TEXT NOT NULL, campaign TEXT NOT NULL, quantity INTEGER NOT NULL, created_at INTEGER NOT NULL)"),db.prepare("CREATE INDEX IF NOT EXISTS site_analytics_outcomes_time ON site_analytics_outcomes(created_at)"),db.prepare("CREATE TABLE IF NOT EXISTS site_analytics_links (view TEXT PRIMARY KEY, link TEXT NOT NULL)")]);
  siteAnalyticsReady.add(db);
}
function validSiteDetail(event,detail){
  if(typeof detail!=="string"||detail.length>260)return false;
  if(event==="scroll")return ["25","50","75","90"].includes(detail);
  if(event==="stay")return ["10","30","60","120","300"].includes(detail);
  if(event==="section_view")return siteAnalyticsSections.has(detail);
  if(event==="link_click"){const [p,h,...rest]=detail.split("#");return !rest.length&&siteAnalyticsPaths(p)&&(!h||siteAnalyticsSections.has(h));}
  if(event==="outbound")return siteAnalyticsSources.has(detail);
  if(event==="diagnosis_step")return /^[1-7]$/.test(detail);
  if(event==="faq_open")return /^[1-9][0-9]?$/.test(detail);
  return detail==="";
}
async function recordSiteOutcome(db,event,campaign="",quantity=1){try{await ensureSiteAnalytics(db);await db.prepare("INSERT INTO site_analytics_outcomes VALUES (?,?,?,?,?)").bind(crypto.randomUUID(),event,campaign,quantity,Date.now()).run();}catch(e){console.error("Site outcome recording failed",e?.name||"Error");}}
function validAnalyticsLink(value){
  if(typeof value!=="string"||value.length>650||!value.startsWith("/")||value.startsWith("//"))return "";
  try{const u=new URL(value,"https://touchcd-crowdfunding.com");if(u.origin!=="https://touchcd-crowdfunding.com"||!siteAnalyticsPaths(u.pathname)||u.hash)return "";const p=new URLSearchParams();for(const k of ["utm_source","utm_medium","utm_campaign","utm_content","utm_term"]){const v=u.searchParams.get(k)||"";if(/^[a-z0-9_-]{1,80}$/i.test(v)&&!/^fan-/i.test(v))p.set(k,v);}return p.has("utm_source")||p.has("utm_campaign")?u.pathname+"?"+p.toString():"";}catch{return "";}
}
async function receiveSiteAnalytics(request,env){
  if(request.method!=="POST")return json({error:"Method not allowed"},405);
  if(!env.DB||request.headers.get("Origin")!==new URL(request.url).origin)return json({error:"Forbidden"},403);
  if(request.headers.get("Sec-Fetch-Site")==="cross-site"||request.headers.get("DNT")==="1"||request.headers.get("Sec-GPC")==="1")return new Response(null,{status:204});
  if(Number(request.headers.get("Content-Length")||0)>2048)return json({error:"Payload too large"},413);
  let b;try{const raw=await request.text();if(raw.length>2048)return json({error:"Payload too large"},413);b=JSON.parse(raw);}catch{return json({error:"Invalid payload"},400);}
  if(!b||!uuidLike(b.session)||!uuidLike(b.view)||!siteAnalyticsPaths(b.page)||!siteAnalyticsEvents.has(b.event)||!validSiteDetail(b.event,b.detail)||!siteAnalyticsSources.has(b.source)||!siteAnalyticsMediums.has(b.medium)||!["mobile","desktop"].includes(b.device))return json({error:"Invalid event"},400);
  if((b.source==="qa")!==(b.session==="1ce1f265-2f4a-4a49-8d6b-a46f7349a4db"))return json({error:"Invalid event"},400);
  try{await ensureSiteAnalytics(env.DB);const db=env.DB;const insert=db.prepare("INSERT OR IGNORE INTO site_analytics_events(session,view,page,event,detail,source,medium,device,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM site_analytics_events WHERE session=?)<1000").bind(b.session,b.view,b.page,b.event,b.detail,b.source,b.medium,b.device,Date.now(),b.session);const link=validAnalyticsLink(b.link);if(b.event==="page_view"&&b.source!=="qa"&&link){await db.batch([insert,db.prepare("INSERT OR IGNORE INTO site_analytics_links(view,link) SELECT view,? FROM site_analytics_events WHERE view=? AND event='page_view' AND session=?").bind(link,b.view,b.session)]);}else await insert.run();return new Response(null,{status:204,headers:{"Cache-Control":"no-store"}});}catch{return json({error:"Analytics unavailable"},503);}
}
async function siteAnalyticsReport(request,env){
  if(request.method!=="GET")return json({error:"Method not allowed"},405);
  if(!env.DB||!await authorized(request,env))return json({error:"管理画面でログインしてください。"},401);
  const url=new URL(request.url),days=[1,7,14,30,90].includes(Number(url.searchParams.get("days")))?Number(url.searchParams.get("days")):7;
  await ensureSiteAnalytics(env.DB);const since=Date.now()-days*86400000;
  const queries={
    total:"SELECT count(CASE WHEN event='page_view' THEN 1 END) views,count(DISTINCT CASE WHEN event='page_view' THEN session END) sessions,count(CASE WHEN event='consult_success' THEN 1 END) consultations FROM site_analytics_events WHERE source<>'qa' AND created_at>=?",
    pages:"WITH v AS (SELECT *,row_number() OVER(PARTITION BY session ORDER BY created_at,view) first_n,row_number() OVER(PARTITION BY session ORDER BY created_at DESC,view DESC) last_n FROM site_analytics_events WHERE source<>'qa' AND created_at>=? AND event='page_view'), x AS (SELECT view,max(CASE WHEN event='stay' AND detail='30' THEN 1 ELSE 0 END) engaged,max(CASE WHEN event='scroll' AND detail='90' THEN 1 ELSE 0 END) scroll90 FROM site_analytics_events WHERE source<>'qa' AND created_at>=? GROUP BY view) SELECT v.page,count(*) views,count(DISTINCT session) sessions,sum(first_n=1) entries,sum(last_n=1) exits,sum(coalesce(x.engaged,0)) engaged,sum(coalesce(x.scroll90,0)) scroll90 FROM v LEFT JOIN x USING(view) GROUP BY v.page ORDER BY views DESC",
    sources:"SELECT source,medium,count(DISTINCT CASE WHEN event='page_view' THEN session END) sessions,count(CASE WHEN event='page_view' THEN 1 END) views,count(CASE WHEN event='consult_success' THEN 1 END) consultations FROM site_analytics_events WHERE source<>'qa' AND created_at>=? GROUP BY source,medium ORDER BY sessions DESC",
    events:"SELECT page,event,detail,count(*) count,count(DISTINCT session) sessions FROM site_analytics_events WHERE source<>'qa' AND created_at>=? GROUP BY page,event,detail ORDER BY page,event,count DESC LIMIT 2000",
    daily:"SELECT date(created_at/1000,'unixepoch','+9 hours') day,count(CASE WHEN event='page_view' THEN 1 END) views,count(DISTINCT CASE WHEN event='page_view' THEN session END) sessions,count(CASE WHEN event='consult_success' THEN 1 END) consultations FROM site_analytics_events WHERE source<>'qa' AND created_at>=? GROUP BY day ORDER BY day",
    devices:"SELECT device,count(CASE WHEN event='page_view' THEN 1 END) views,count(DISTINCT CASE WHEN event='page_view' THEN session END) sessions FROM site_analytics_events WHERE source<>'qa' AND created_at>=? GROUP BY device"
  };
  const result={days,since,timezone:"Asia/Tokyo"};
  const today=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
  const requestedDay=url.searchParams.get("date")||today;
  const day=/^\d{4}-\d{2}-\d{2}$/.test(requestedDay)&&Number.isFinite(Date.parse(requestedDay+"T00:00:00+09:00"))&&new Date(Date.parse(requestedDay+"T00:00:00+09:00")+9*3600000).toISOString().slice(0,10)===requestedDay?requestedDay:today;
  const dayStart=Date.parse(day+"T00:00:00+09:00");
  result.linkDate=day;
  const linkSql=period=>`SELECT strftime('${period}',e.created_at/1000,'unixepoch','+9 hours') bucket,coalesce(l.link,'') link,e.source,e.medium,count(CASE WHEN e.event='page_view' THEN 1 END) views,count(DISTINCT CASE WHEN e.event='page_view' THEN e.session END) sessions,count(DISTINCT CASE WHEN e.event='reserve_success_client' THEN e.session END) completions,count(DISTINCT CASE WHEN e.event='consult_success' THEN e.session END) consultations FROM site_analytics_events e LEFT JOIN site_analytics_links l ON l.view=e.view WHERE e.source<>'qa' AND e.created_at>=? AND e.created_at<? AND e.event IN ('page_view','reserve_success_client','consult_success') GROUP BY 1,2,3,4 ORDER BY 1 DESC,5 DESC,2,3,4`;
  result.linkDaily=(await env.DB.prepare(linkSql('%Y-%m-%d')).bind(since,Date.now()+1).all()).results;
  result.linkHourly=(await env.DB.prepare(linkSql('%Y-%m-%d %H:00')).bind(dayStart,dayStart+86400000).all()).results;
  if(url.searchParams.get("format")==="links_csv"){
    const cell=v=>'"'+String(v??"").replace(/"/g,'""')+'"';
    const rows=[["区分","日本時間","集客URL（パス＋UTM）","流入元","種別","閲覧数","セッション数","予約完了セッション（画面計測）","相談成功セッション（画面計測）"]];
    for(const [label,list] of [["日別",result.linkDaily],["時間別",result.linkHourly]])for(const x of list)rows.push([label,x.bucket,x.link||"URL未特定",x.source,x.medium,x.views,x.sessions,x.completions,x.consultations]);
    return new Response("\uFEFF"+rows.map(x=>x.map(cell).join(",")).join("\r\n"),{headers:{"Content-Type":"text/csv; charset=utf-8","Content-Disposition":"attachment; filename=touchcd-link-analytics.csv","Cache-Control":"no-store"}});
  }
  for(const [key,sql] of Object.entries(queries)){const rows=(await env.DB.prepare(sql).bind(...(key==="pages"?[since,since]:[since])).all()).results;result[key]=key==="total"?rows[0]:rows;}
  try{result.legacy=(await env.DB.prepare("SELECT campaign_id,event,count(DISTINCT visitor) sessions FROM fan_funnel_events WHERE created_at>=? GROUP BY campaign_id,event ORDER BY campaign_id,event").bind(since).all()).results;}catch{result.legacy=[];}
  // Same-session cohorts; later steps require the earlier steps. Client events are distinct from operational outcomes.
  result.funnels=(await env.DB.prepare(`WITH e AS (SELECT session,page,event,created_at FROM site_analytics_events WHERE source<>'qa' AND created_at>=?), f AS (
  SELECT session, min(CASE WHEN page='/for-artists' AND event='page_view' THEN created_at END) a, min(CASE WHEN page='/consultation' AND event='page_view' THEN created_at END) b, min(CASE WHEN event='consult_start' THEN created_at END) c, min(CASE WHEN event='consult_submit' THEN created_at END) d, min(CASE WHEN event='consult_success' THEN created_at END) z FROM e GROUP BY session
  ), p AS (SELECT session,min(CASE WHEN event='page_view' THEN created_at END) a,min(CASE WHEN event='reserve_open' THEN created_at END) b,min(CASE WHEN event='reserve_start' THEN created_at END) c,min(CASE WHEN event='reserve_submit' THEN created_at END) d,min(CASE WHEN event='reserve_verify' THEN created_at END) v,min(CASE WHEN event='reserve_success_client' THEN created_at END) z FROM e WHERE page LIKE '/works/%' GROUP BY session)
, steps(funnel,step,label) AS (VALUES ('artist',1,'アーティスト向けページ'),('artist',2,'相談ページ'),('artist',3,'フォーム入力'),('artist',4,'送信'),('artist',5,'受付成功（画面計測）'),('consult',1,'相談ページ（全流入）'),('consult',2,'フォーム入力'),('consult',3,'送信'),('consult',4,'受付成功（画面計測）'),('reservation',1,'作品ページ'),('reservation',2,'予約フォーム表示'),('reservation',3,'フォーム入力'),('reservation',4,'予約情報送信'),('reservation',5,'メール認証操作'),('reservation',6,'予約完了（画面計測）')),
  amax AS (SELECT max(CASE WHEN a IS NOT NULL THEN 1 ELSE 0 END) x FROM f),
  cohort AS (SELECT 'artist' kind,a,b,c,d,NULL v,z FROM f UNION ALL SELECT 'consult',b,b,c,d,NULL,z FROM f UNION ALL SELECT 'reservation',a,b,c,d,v,z FROM p)
  SELECT st.funnel,st.step,st.label,count(CASE WHEN co.a IS NOT NULL AND
  CASE WHEN st.funnel='artist' THEN CASE st.step WHEN 1 THEN 1 WHEN 2 THEN co.b>=co.a WHEN 3 THEN co.b>=co.a AND co.c>=co.b WHEN 4 THEN co.b>=co.a AND co.c>=co.b AND co.d>=co.c ELSE co.b>=co.a AND co.c>=co.b AND co.d>=co.c AND co.z>=co.d END
  WHEN st.funnel='consult' THEN CASE st.step WHEN 1 THEN 1 WHEN 2 THEN co.c>=co.a WHEN 3 THEN co.c>=co.a AND co.d>=co.c ELSE co.c>=co.a AND co.d>=co.c AND co.z>=co.d END
  ELSE CASE st.step WHEN 1 THEN 1 WHEN 2 THEN co.b>=co.a WHEN 3 THEN co.b>=co.a AND co.c>=co.b WHEN 4 THEN co.b>=co.a AND co.c>=co.b AND co.d>=co.c WHEN 5 THEN co.b>=co.a AND co.c>=co.b AND co.d>=co.c AND co.v>=co.d ELSE co.b>=co.a AND co.c>=co.b AND co.d>=co.c AND co.v>=co.d AND co.z>=co.v END END THEN 1 END) sessions
  FROM steps st LEFT JOIN cohort co ON co.kind=st.funnel GROUP BY st.funnel,st.step,st.label ORDER BY st.funnel,st.step`).bind(since).all()).results;
  result.transitions=(await env.DB.prepare("WITH v AS (SELECT page,lead(page) OVER(PARTITION BY session ORDER BY created_at,view) next_page,session FROM site_analytics_events WHERE source<>'qa' AND event='page_view' AND created_at>=?) SELECT page,next_page,count(*) count,count(DISTINCT session) sessions FROM v WHERE next_page IS NOT NULL AND page<>next_page GROUP BY page,next_page ORDER BY count DESC LIMIT 200").bind(since).all()).results;
  result.outcomes=(await env.DB.prepare("SELECT event,campaign,count(*) count,sum(quantity) quantity FROM site_analytics_outcomes WHERE created_at>=? GROUP BY event,campaign ORDER BY event,campaign").bind(since).all()).results;
  result.reservations=(await env.DB.prepare("SELECT campaign_id,count(*) people,coalesce(sum(quantity),0) quantity,coalesce(sum(CASE WHEN paid=1 THEN quantity ELSE 0 END),0) paid_quantity FROM reservations WHERE email_verified_at IS NOT NULL GROUP BY campaign_id ORDER BY campaign_id").all()).results;
  if(url.searchParams.get("format")==="csv"){const cell=v=>'"'+String(v??"").replace(/"/g,'""')+'"';let rows=[["report","page_or_key","event_or_medium","detail","views_or_count","sessions","entries","exits","engaged","scroll90","consultations"]];for(const x of result.pages)rows.push(["pages",x.page,"","",x.views,x.sessions,x.entries,x.exits,x.engaged,x.scroll90,""]);for(const x of result.sources)rows.push(["sources",x.source,x.medium,"",x.views,x.sessions,"","","","",x.consultations]);for(const x of result.events)rows.push(["events",x.page,x.event,x.detail,x.count,x.sessions]);for(const x of result.daily)rows.push(["daily",x.day,"","",x.views,x.sessions,"","","","",x.consultations]);for(const x of result.devices)rows.push(["devices",x.device,"","",x.views,x.sessions]);for(const x of result.legacy)rows.push(["legacy",x.campaign_id,x.event,"","",x.sessions]);for(const x of result.funnels)rows.push(["funnel",x.funnel,String(x.step),x.label,"",x.sessions]);for(const x of result.transitions)rows.push(["transition",x.page,x.next_page,"",x.count,x.sessions]);for(const x of result.outcomes)rows.push(["confirmed",x.campaign,x.event,"",x.count,x.quantity]);for(const x of result.reservations)rows.push(["active_reservations",x.campaign_id,"","",x.quantity,x.people,"","","","",x.paid_quantity]);return new Response("\uFEFF"+rows.map(x=>x.map(cell).join(",")).join("\r\n"),{headers:{"Content-Type":"text/csv; charset=utf-8","Content-Disposition":"attachment; filename=touchcd-site-analytics.csv","Cache-Control":"no-store"}});}
  return json(result);
}
function siteAnalyticsAdminPage(){
  const table=(id,title,heads)=>'<h2>'+title+'</h2><div class="tablewrap"><table><thead><tr>'+heads.map(x=>'<th>'+x+'</th>').join("")+'</tr></thead><tbody id="'+id+'"></tbody></table></div>';
  return '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>アクセス分析｜touchCD</title><link rel="stylesheet" href="/consultation.css"></head><body><main><section><p><a href="/manage">← 管理画面</a></p><h1>アクセス分析</h1><p>ページ・流入元・操作・成果を匿名セッション単位で集計します。管理者ログインが必要です。</p><label>集計期間 <select id="days"><option value="1">過去24時間</option><option value="7" selected>過去7日間</option><option value="14">過去14日間</option><option value="30">過去30日間</option><option value="90">過去90日間</option></select></label><button id="reload" type="button">再集計</button> <a id="csv" href="/api/manage/site-analytics?days=7&amp;format=csv">CSVダウンロード</a><p id="status" role="status"></p><p id="totals"></p>'+'<h2>集客URL別の実績</h2><label>集客URL <select id="link-filter"><option value="">すべて</option></select></label><label>時間別の日付（日本時間） <input type="date" id="link-date"></label><p><a id="links-csv" href="/api/manage/site-analytics?days=7&amp;format=links_csv">集客URL集計CSV</a></p><p>日別は上の集計期間、時間別は選択日0〜23時。予約・相談完了は画面で計測されたセッション数で、認証済み予約の実数とは別です。旧データ・UTMなし・計測できなかったURLは「URL未特定」として流入元別に表示します。</p>'+table("link-daily","集客URL × 日別（日本時間）",["日付","集客URL・流入元","閲覧数","セッション数","予約完了（画面）","相談成功（画面）"])+table("link-hourly","集客URL × 1時間別（日本時間）",["時間","集客URL・流入元","閲覧数","セッション数","予約完了（画面）","相談成功（画面）"])+table("funnels","成果までの流れ（同一セッション）",["種類","段階","行動","セッション数","開始からの到達率"])+table("pages","ページ別",["ページ","閲覧","セッション","入口","最終閲覧","最終閲覧率","30秒以上","30秒以上率","90%スクロール"])+table("transitions","ページ間の移動",["移動元","移動先","回数","セッション数"])+table("sources","流入元",["流入元","種別","セッション","閲覧","相談成功"])+table("daily","日別（日本時間）",["日付","閲覧","セッション","相談成功"])+table("devices","端末",["端末","閲覧","セッション"])+table("events","操作・成果",["ページ","イベント","詳細","回数","セッション"])+table("outcomes","サーバー確認済み成果（選択期間）",["成果","企画","件数","個数"])+table("reservations","現在のメール認証済み予約（累計）",["企画","人数","予約個数","入金済個数"])+table("legacy","既存の作品別予約ファネル（別集計）",["企画","イベント","訪問ID数"])+'<p>入口・最終閲覧は選択期間中に記録された最初・最後のページです。進行中の訪問や計測漏れがあるため確定した離脱ではありません。最終閲覧率は最終閲覧数÷閲覧数。ファネルは同じ匿名セッション内の最初の記録を順序確認した保守的な推計です。サーバー確認済み成果とは別集計です。</p></section></main><script defer src="/site-analytics-admin.js"></script></body></html>';
}
function siteAnalyticsJs(value){return new Response(value,{headers:{"Content-Type":"text/javascript; charset=utf-8","Cache-Control":"no-cache","X-Content-Type-Options":"nosniff"}});}

function assetResponse(request, pathname, asset, status = 200) {
  const path=new URL(request.url).pathname.replace(/\/+$/, '')||'/';
  if(status===200&&typeof asset==='string'&&mediaTypes[pathname]?.startsWith('text/html')&&siteAnalyticsPaths(path))asset=asset.replace(/<\/body>/i,'<script defer src="/site-analytics.js"></script></body>');
  if(path==='/manage'&&typeof asset==='string')asset=asset.replace(/<\/body>/i,'<nav aria-label="アクセス分析"><a href="/manage/analytics">サイト全体のアクセス分析・CSV</a></nav></body>');
  return new Response(request.method === "HEAD" ? null : typeof asset === "string" ? asset : Uint8Array.from(atob(asset.base64), (c) => c.charCodeAt(0)), {
    status,
    headers: {
      "Content-Type": mediaTypes[pathname],
      "Cache-Control": pathname.endsWith(".webp") ? "public, max-age=3600" : "no-cache",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' https: blob:; media-src 'self' https:; script-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; frame-src " + (pathname === "/consultation" || (pathname === "/" && ["/","/about"].includes(new URL(request.url).pathname)) ? "https://ippuku-event.cdman1106.workers.dev" : "'none'"),
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      ...(pathname === "/manage" ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
    },
  });
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const { pathname, origin } = url;
  const route = parseRelease(pathname);
  const growthRoute=pathname.match(/^\/f\/([a-f0-9]{32})(\/card\.svg)?$/);
  if(growthRoute)return growthRefRoute(request,env,growthRoute[1],!!growthRoute[2]);
  const growthMusic=pathname.match(/^\/fan\/music\/([a-z0-9-]+)\/([a-z0-9-]+)$/);
  if(growthMusic&&["GET","HEAD"].includes(request.method))return growthPage(request,env,await findCampaign(env,{artist:growthMusic[1],project:growthMusic[2]}));
  if(pathname==="/fan-unsubscribe")return fanUnsubscribe(request,env,url);
  const fanAudio=pathname.match(/^\/fan-audio\/([a-zA-Z0-9_-]+)\.mp3$/);
  if(fanAudio)return serveFanAudio(request,env,fanAudio[1]);
  if (pathname === "/api/stripe/webhook" && request.method === "POST") return stripeWebhook(request,env);
  const deliveryInvite=pathname.match(/^\/delivery-payment\/([a-f0-9-]{72})$/);
  if(deliveryInvite)return startDeliveryCheckout(request,env,deliveryInvite[1]);
  const giftInvite=pathname.match(/^\/gift-reservation\/([a-f0-9-]{36})\/([a-f0-9]{64})$/);
  if(giftInvite)return giftReservationPage(request,env,giftInvite[1],giftInvite[2]);
  const invite = pathname.match(/^\/payment\/([a-f0-9-]{72})$/);
  if (invite) return startStripeCheckout(request,env,invite[1]);
  if (["GET", "HEAD"].includes(request.method)) {
    if (pathname === "/tokushoho") return assetResponse(request, "/", commerceDisclosure(request, env));
    if (pathname === "/pickup-example") return assetResponse(request, "/", pickupExample(request));
    if (["/preview/izumi-wada", "/works/izumi-wada"].includes(pathname)) {
      const campaign = await findCampaign(env, { id: izumiCampaignId });
      const html=izumiWadaPreview(request,campaign?await publicData(env,campaign):null);
      return assetResponse(request,"/",pathname==="/works/izumi-wada"?await growthExistingPage(request,env,campaign,html):html.replace("<!--growth-inline-->",""));
    }
    if (["/preview/izumi-wada/artist", "/works/izumi-wada/artist"].includes(pathname)) return assetResponse(request, "/", izumiStoryPage(request, "artist"));
    if (["/preview/izumi-wada/making", "/works/izumi-wada/making"].includes(pathname)) return assetResponse(request, "/", izumiStoryPage(request, "making"));
    if(pathname==="/works/izumi-wada/reserve"||pathname==="/works/izumi-wada/reserve/"){
      const target=new URL("/works/izumi-wada",url);target.search=url.search;target.hash="izumi-order";
      return new Response(null,{status:302,headers:{Location:target.href,"Cache-Control":"no-store"}});
    }
    const izumiSubpage = pathname.match(/^\/(?:works|preview)\/izumi-wada\/(product|experience|payment|delivery|live|faq|reserve)\/?$/);
    if (izumiSubpage) {
      const campaign = await findCampaign(env, { id: izumiCampaignId });
      return assetResponse(request, "/", izumiWadaPreview(request, campaign ? await publicData(env, campaign) : null, izumiSubpage[1]));
    }
    if (["/about","/guide","/for-artists"].includes(pathname)) return assetResponse(request, "/", home(request, [], pathname.slice(1)));
    if (pathname === "/") {
      const rows = await catalog(env);
      const real = rows.filter((project) => !project.demo);
      const visible = real.length ? real : rows;
      return assetResponse(request, "/", home(request, await Promise.all(visible.map((p) => publicData(env, p)))));
    }
    if (route) {
      if (route.project) {
        const project = await findCampaign(env, route);
        if(project){
          const data=await publicData(env,project),html=isIzumiCampaign(project)?izumiWadaPreview(request,data):projectPage(request,data);
          return assetResponse(request,"/",await growthExistingPage(request,env,project,html));
        }
      } else {
        const rows = await catalog(env, route.artist);
        if (rows.length) return assetResponse(request, "/", artistPage(request, await Promise.all(rows.map((p) => publicData(env, p)))));
      }
      return assetResponse(request, "/", notFound(request), 404);
    }
    if (Object.hasOwn(mediaTypes, pathname)) return assetResponse(request, pathname, siteAssets[pathname]);
  }
  if (!pathname.startsWith("/api/")) return assetResponse(request, "/", notFound(request), 404);
  if (request.method !== "GET" && request.headers.get("Origin") !== origin) return json({ error: "操作を確認できません。" }, 403);
  if (pathname === "/api/consultation" && request.method === "POST") {const response=await submitConsultation(request,env);if(response.status===201&&env.DB)await recordSiteOutcome(env.DB,"consultation_confirmed");return response;}
  if (pathname === "/api/admin-login/request" && request.method === "POST") return requestAdminCode(request,env);
  if (pathname === "/api/admin-login/verify" && request.method === "POST") return verifyAdminCode(request,env);
  if (pathname === "/api/admin-login/logout" && request.method === "POST") {
    if (env.DB && mailReady(env)) {
      const tokens = new Set([adminCookieToken(request),(request.headers.get("Authorization") || "").slice(7)]);
      for (const token of tokens) if (/^[a-f0-9-]{72}$/.test(token)) await env.DB.prepare("DELETE FROM admin_sessions WHERE digest = ?").bind(await emailDigest(env,["admin-session",token])).run();
    }
    return adminCookieResponse({loggedOut:true},adminCookie("",0));
  }
  const artist = url.searchParams.get("artist");
  const project = url.searchParams.get("project");
  const id = url.searchParams.get("id");
  if(pathname==="/api/growth")return growthApi(request,env,await findCampaign(env,{artist,project}));
  if(pathname==="/api/fans")return fanApi(request,env,await findCampaign(env,{artist,project}));
  if ((pathname === "/api/campaign" && request.method === "GET") ||
      (["/api/reservations", "/api/verify-email", "/api/cancel-code", "/api/cancel-reservation", "/api/lookup-code", "/api/lookup-reservations"].includes(pathname) && request.method === "POST")) {
    const campaign = await findCampaign(env, { artist, project });
    if (!campaign) return json({ error: "作品が見つかりません。" }, 404);
    if (pathname === "/api/campaign") return json(await publicData(env, campaign));
    if (pathname === "/api/verify-email") return startVerification(request, env, campaign);
    if (pathname === "/api/lookup-code") return startVerification(request, env, campaign, false, true);
    if (pathname === "/api/lookup-reservations") return lookupReservations(request, env, campaign);
    if (pathname === "/api/cancel-code") return startVerification(request, env, campaign, true);
    if (pathname === "/api/cancel-reservation") return cancelReservation(request, env, campaign);
    return reserve(request, env, campaign);
  }

  if (pathname.startsWith("/api/manage/")) {
    const previewAccess = env.PREVIEW_DEMO_ADMIN === "1" && env.RESERVATIONS_OPEN !== "1";
    if (!previewAccess && !(await authorized(request, env))) return json({ error: "管理キーを確認してください。" }, 401);
    if (!env.DB) return json({ error: "予約データベースの接続が必要です。" }, 503);
    if (pathname === "/api/manage/projects") {
      if (request.method === "GET") return json({ projects: await catalog(env, null, true), intakeEnabled: intakeOpen(env), mailConfigured: mailReady(env) });
      if (request.method === "PUT") return saveProject(request, env);
    }
    const campaign = await findCampaign(env, { id }, true);
    if (!campaign) return json({ error: "作品が見つかりません。" }, 404);
    if(pathname==="/api/manage/fans"){if(previewAccess)return json({error:"本番管理画面で操作してください。"},403);return fanManage(request,env,campaign);}
    if (pathname === "/api/manage/automation" && request.method === "PUT") {if(previewAccess)return json({error:"本番管理画面で設定してください。"},403);return saveAutomation(request,env,campaign);}
    const lifecycle=await automationState(env.DB,campaign.id);
    if(lifecycle?.outcome && request.method==="PUT" && ["/api/manage/payment-settings","/api/manage/settings","/api/manage/reservation","/api/manage/stripe-guide","/api/manage/payment-link"].includes(pathname))return json({error:"製造判定済みのため変更できません。"},409);
    if(lifecycle?.outcome==="failed"&&["/api/manage/pickup","/api/manage/shipped","/api/manage/payment-receipt"].includes(pathname))return json({error:"製造不成立の企画です。"},409);
    if (pathname === "/api/manage/settings" && request.method === "GET") {
      const [settings, data, paymentSettings, entries] = await Promise.all([
        getSettings(env.DB, campaign), publicData(env, campaign), getPaymentSettings(env.DB, campaign),
        env.DB.prepare(`SELECT r.id, r.name, r.email, r.quantity, r.paid, r.created_at, r.email_verified_at,
          r.pickup_at, r.paid_receipt_id, r.payment_url, r.fulfillment, r.shipping_fee, r.postal_code,
          r.shipping_address, dc.status AS delivery_change_status, dc.sent_at AS delivery_change_sent_at, dc.paid_at AS delivery_change_paid_at, dc.shipping_name AS delivery_shipping_name, dc.amount AS delivery_change_amount, rf.status AS refund_status, rf.amount AS refund_amount, p.sent_at AS receipt_sent_at, n.number AS pickup_number, so.guide_sent_at AS stripe_guide_sent_at, CASE WHEN so.reservation_id IS NULL THEN 0 ELSE 1 END AS stripe_managed FROM reservations r
          LEFT JOIN payment_receipts p ON p.id = r.paid_receipt_id
          LEFT JOIN pickup_numbers n ON n.reservation_id = r.id
          LEFT JOIN stripe_orders so ON so.reservation_id = r.id
          LEFT JOIN delivery_changes dc ON dc.reservation_id = r.id
          LEFT JOIN automation_refunds rf ON rf.reservation_id = r.id
          WHERE r.campaign_id = ? ORDER BY r.created_at DESC`).bind(campaign.id).all(),
      ]);
      return json({ settings, data, paymentSettings, automation:await automationOverview(env.DB,campaign.id), stripeConfigured:stripeReady(env), reservations: entries.results.map((entry) => ({ ...entry, pickup_code: entry.paid && entry.fulfillment === "pickup" ? String(entry.pickup_number ?? pickupCode(entry.id)) : null })) });
    }
    if(pathname==="/api/manage/gift-report"&&request.method==="GET")return json(await giftReport(env.DB,campaign));
    if (pathname === "/api/manage/payment-settings" && request.method === "PUT") return savePaymentSettings(request, env.DB, campaign);
    if (pathname === "/api/manage/delivery-change" && request.method === "PUT") {if(previewAccess)return json({error:"本番管理画面で操作してください。"},403);return issueDeliveryChange(request,env,campaign);}
    if (pathname === "/api/manage/stripe-guide" && request.method === "PUT") return issueStripeGuide(request,env,campaign);
    if (pathname === "/api/manage/payment-link" && request.method === "PUT") return savePaymentLink(request, env.DB, campaign);
    if (pathname === "/api/manage/payment-guide" && request.method === "POST") return draftPaymentGuide(request, env, campaign);
    if (pathname === "/api/manage/settings" && request.method === "PUT") return saveSettings(request, env.DB, campaign);
    if (pathname === "/api/manage/reservation" && request.method === "PUT") return editReservation(request, env, campaign);
    if (pathname === "/api/manage/pickup" && request.method === "PUT") return markPickedUp(request, env.DB, campaign);
    if (pathname === "/api/manage/shipped" && request.method === "PUT") return markShipped(request, env, campaign);
    if (pathname === "/api/manage/payment-receipt" && request.method === "PUT") {
      const body = await readBody(request);
      if (!uuidLike(body?.id)) return json({ error: "予約番号をご確認ください。" }, 400);
      const receipt = await deliverReceipt(env, campaign, body.id);
      if (receipt === "sent") return json({ receipt });
      return json({ error: receipt === "pending" ? "メールを送信できませんでした。配信設定を確認してから再試行してください。" :
        "送信待ちの支払い完了メールはありません。" }, 409);
    }
  }
  return json({ error: "ページが見つかりません。" }, 404);
}

const migrationLedger = `CREATE TABLE IF NOT EXISTS d1_migrations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
)`;
const verifiedDatabases = new WeakSet();

async function initializeEmptyDatabase(db) {
  const existing = await db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_KV', 'd1_migrations') LIMIT 1`).bind().first();
  if (existing) return false;
  // All statements are idempotent, so simultaneous first requests can safely race.
  await db.batch([
    db.prepare(migrationLedger).bind(),
    ...initialSchema.map((sql) => db.prepare(sql).bind()),
    ...initialMigrations.map((name) => db.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)").bind(name)),
  ]);
  return true;
}

async function ensureReleaseDetails(db) {
  if (verifiedDatabases.has(db)) { await ensureAutomation(db); return; }
  const ledger = await db.prepare("SELECT name FROM sqlite_schema WHERE name = 'd1_migrations'").bind().first();
  const applied = ledger && await db.prepare("SELECT name FROM d1_migrations WHERE name = ?").bind(releaseMigration).first();
  if (!applied && !(await initializeEmptyDatabase(db))) {
    for (let attempt = 0; ; attempt++) {
      const [projects, reservations] = await Promise.all([
        db.prepare("PRAGMA table_info(projects)").all(),
        db.prepare("PRAGMA table_info(reservations)").all(),
      ]);
      const columns = {
        projects: new Set(projects.results.map(({ name }) => name)),
        reservations: new Set(reservations.results.map(({ name }) => name)),
      };
      const pending = releaseColumns.filter(({ table, column }) => !columns[table].has(column));
      try {
        await db.batch([
          db.prepare(migrationLedger).bind(),
          ...pending.map(({ sql }) => db.prepare(sql).bind()),
          db.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)").bind(releaseMigration),
        ]);
        break;
      } catch (error) {
        // Another request may have applied the migration after the schema read.
        if (attempt > 0 || !/duplicate column name/i.test(error.message)) throw error;
      }
    }
  }
  await db.prepare("CREATE TABLE IF NOT EXISTS project_launches (campaign_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, started_at TEXT NOT NULL)").run();
  await ensureAutomation(db);
  verifiedDatabases.add(db);
}

export default {
  async scheduled(controller,env,ctx){ctx.waitUntil(Promise.allSettled([runPaymentAutomation(env),runFanNotices(env),runGrowthWeekly(env)]));},
  async fetch(request, env) {
    try {
      const { pathname } = new URL(request.url);
      if(pathname==="/site-analytics.js"&&request.method==="GET")return siteAnalyticsJs(siteAnalyticsClient);
      if(pathname==="/site-analytics-admin.js"&&request.method==="GET")return siteAnalyticsJs(siteAnalyticsDashboard);
      if(pathname==="/api/site-analytics")return receiveSiteAnalytics(request,env);
      if(pathname==="/api/manage/site-analytics")return siteAnalyticsReport(request,env);
      if(pathname==="/manage/analytics"&&request.method==="GET")return assetResponse(request,"/manage",siteAnalyticsAdminPage());
      if (env.DB && (pathname === "/" || pathname.startsWith("/artists/") || pathname.startsWith("/works/") || pathname.startsWith("/preview/") || pathname.startsWith("/payment/") || pathname.startsWith("/delivery-payment/") || pathname.startsWith("/api/") || pathname.startsWith("/fan/music/"))) {
        await ensureReleaseDetails(env.DB);
      }
      return await handleRequest(request, env);
    } catch (error) {
      console.error("Request failed", error instanceof Error ? error.name : "Unknown error");
      return json({ error: "一時的に利用できません。時間をおいてお試しください。" }, 503);
    }
  },
};
