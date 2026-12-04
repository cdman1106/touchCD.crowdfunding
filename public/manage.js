const $ = (id) => document.getElementById(id);
const login = $("login");
const editor = $("project-form");
const settings = $("settings");
const paymentSettings = $("payment-settings-form");
const guideDialog = $("payment-guide-dialog");
const status = $("admin-status");
const labels = { draft: "下書き", unlisted: "リンク限定", listed: "一覧掲載" };
const pathFor = ({ artistSlug, slug }) => `/artists/${artistSlug}/${slug}`;

let adminChallenge = "";
let stripeConfigured = false;
let automationConfig=null;
$("save-automation").addEventListener("click",async()=>{if(!selected)return;const enabled=$("automation-enabled").checked,refundsEnabled=$("automation-refunds").checked;if(refundsEnabled&&!enabled){$("automation-feedback").textContent="自動運用を有効にしてください。";return;}if(refundsEnabled&&!automationConfig?.refundsEnabled&&!confirm("不成立時の条件を満たす決済を全額返金します。有効化しますか？"))return;const id=selected,button=$("save-automation");button.disabled=true;try{await api(`automation?id=${encodeURIComponent(id)}`,{enabled,refundsEnabled});if(selected===id)await loadReservations(id);$("automation-feedback").textContent="設定を保存しました。";}catch(e){$("automation-feedback").textContent=e.message;}finally{button.disabled=false;}});
let batchInProgress = false;
let batchEligible = false;
const bulkGuide = $("bulk-stripe-guide");
function bulkTargets(){return reservations.filter(e=>!e.paid && e.email_verified_at && !e.stripe_guide_sent_at && (!e.payment_url || e.stripe_managed));}
function updateBulkGuide(){const n=bulkTargets().length;bulkGuide.hidden=!stripeConfigured;bulkGuide.disabled=batchInProgress||!batchEligible||!n;bulkGuide.textContent=`未送信の予約者 ${n}件へ一括送信`;}
let projects = [];
let reservations = [];
let selected = null;
let selectionRevision = 0;
const pickupSearch = $("pickup-search");
const compactCode = (value) => String(value || "").trim().replaceAll("-", "").toUpperCase();
const legacyCode = (entry) => entry.pickup_code && entry.pickup_number == null ? compactCode(entry.id).slice(0, 12) : "";
const matchesPickup = (entry, code) => Boolean(entry.pickup_code && [compactCode(entry.pickup_code), legacyCode(entry)].filter(Boolean).includes(compactCode(code)));

async function api(path, body, method = "PUT") {
  const headers = {};

  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(`/api/manage/${path}`, {
    headers, credentials: "same-origin", cache: "no-store",
    ...(body && { method, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function renderList() {
  $("project-list").replaceChildren(...projects.map((project) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-pressed", String(project.id === selected));
    const heading = document.createElement("strong");
    heading.textContent = project.title;
    const details = document.createElement("span");
    details.textContent = `${project.artist} · ${project.demo ? "サンプル" : labels[project.visibility]}`;
    button.append(heading, details);
    button.addEventListener("click", () => select(project.id).catch(showError));
    li.append(button);
    return li;
  }));
}

function renderEditor(project) {
  $("editor-title").textContent = project?.title || "新しい作品";
  editor.hidden = Boolean(project && !project.managed);
  $("fixed-note").hidden = !editor.hidden;
  const showLink = project && project.visibility !== "draft";
  $("share-row").hidden = !showLink;
  if (showLink) $("view-project").href = pathFor(project);
  editor.reset();
  for (const input of editor.elements) {
    if (!input.name) continue;
    const field = input.name;
    if (["artist", "artistSlug", "slug"].includes(field)) input.readOnly = Boolean(project);
    if (!project || !Object.hasOwn(project, field)) continue;
    if (input.type === "checkbox") input.checked = project[field];
    else if (["deadline", "audioAt"].includes(field)) input.value = project[field]?.slice(0, 16) || "";
    else input.value = project[field];
  }
  updatePath();
}

function updatePath() {
  const { artistSlug, slug } = editor.elements;
  const path = pathFor({ artistSlug: artistSlug.value || "artist", slug: slug.value || "release" });
  $("path-preview").textContent = path;
}

function renderEntry(entry) {
  const li = document.createElement("li");
  li.className = "entry";
  const info = document.createElement("p");
  info.textContent = `${entry.name} · ${entry.email}`;
  const state = document.createElement("p");
  state.className = "entry-status";
  const receipt = entry.receipt_sent_at ? "支払い完了メール送信済み" :
    entry.paid_receipt_id ? "支払い完了メール未送信" : "メール未発行";
  const shipping = entry.fulfillment === "shipping";
  state.textContent = entry.pickup_at ? (shipping ? "発送済み" : "受取済み") : entry.paid ? `入金済み · ${receipt}` :
    entry.email_verified_at ? "アドレス認証済み · 入金待ち" : "旧予約 · 入金待ち";
  if(entry.refund_status)state.textContent=entry.refund_status==="succeeded"?`返金済み · ¥${entry.refund_amount.toLocaleString("ja-JP")}`:entry.refund_status==="review"?"返金：要確認":"返金：処理中";
  if(entry.delivery_change_status)state.textContent+=" · 配送変更："+({issued:"支払い待ち",paid:"入金済み",review:"要確認"}[entry.delivery_change_status]||entry.delivery_change_status);
  li.append(info, state);
  const projectId = selected;
  if (shipping) {
    const delivery = document.createElement("p");
    delivery.className = "pickup-entry-code";
    delivery.textContent = `自宅配送 · 送料 ¥${entry.shipping_fee.toLocaleString("ja-JP")} · ${entry.shipping_address ? "〒"+entry.postal_code+" "+entry.shipping_address : "配送先未登録・発送前に要確認"}`;
    if(entry.delivery_change_status==="paid")delivery.textContent=`配送変更費用 ¥${entry.delivery_change_amount.toLocaleString("ja-JP")} 入金済み · ${entry.delivery_shipping_name||entry.name} 様 · 〒${entry.postal_code} ${entry.shipping_address}`;
    li.append(delivery);
  }
  if (entry.paid) {
    const displayCode = document.createElement("p");
    displayCode.className = "pickup-entry-code";
    displayCode.textContent = `受取コード ${entry.pickup_code}`;
    if (!shipping) li.append(displayCode);
    if (!entry.pickup_at) {
      const actions = document.createElement("div");
      actions.className = "entry-actions";
      if (shipping) {
        addEntryAction(actions, "発送済みにする", "shipped", projectId, { id: entry.id }, "発送済みとして記録しました。");
      } else if (!entry.delivery_change_status && matchesPickup(entry, pickupSearch.value)) {
        addEntryAction(actions, "受取済みにする", "pickup", projectId, { id: entry.id, code: pickupSearch.value }, "受取済みにしました。");
      }
      if(!shipping && stripeConfigured && (!entry.delivery_change_status || (entry.delivery_change_status==="issued"&&!entry.delivery_change_sent_at)) && automationConfig?.outcome!=="failed"){
        const b=document.createElement("button");b.type="button";b.className="small-button";b.textContent="配送変更1,500円の決済案内を送る";b.addEventListener("click",async()=>{if(!confirm("ライブ終了・未受取・購入者の配送希望を確認済みですか？ 1,500円の追加決済案内を送信します。"))return;b.disabled=true;try{await api(`delivery-change?id=${encodeURIComponent(projectId)}`,{id:entry.id,confirmed:true});if(selected===projectId)await loadReservations(projectId);status.textContent="配送変更の案内を送信しました。";}catch(e){showError(e);}finally{b.disabled=false;}});actions.append(b);
      }
      if (entry.paid_receipt_id && !entry.receipt_sent_at) {
        addEntryAction(actions, "支払い完了メールを再試行", "payment-receipt", projectId, { id: entry.id }, "支払い完了メールを送信しました。");
      }
      li.append(actions);
    }
  }
  if (entry.pickup_at || entry.refund_status || automationConfig?.outcome==="failed") return li;
  const form = document.createElement("form");
  const quantityField = document.createElement("label");
  quantityField.textContent = "個数";
  const quantity = document.createElement("input");
  Object.assign(quantity, { type: "number", min: "1", max: "5", required: true, value: entry.quantity });
  quantityField.append(quantity);
  const paidField = document.createElement("label");
  paidField.className = "check-field";
  const paid = document.createElement("input");
  Object.assign(paid, { type: "checkbox", checked: Boolean(entry.paid) });
  paidField.append(paid, "入金済み");
  const save = document.createElement("button");
  Object.assign(save, { type: "submit", className: "small-button", textContent: "保存" });
  form.append(quantityField, paidField, save);
  if (!entry.stripe_managed) li.append(form);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const result = await api(`reservation?id=${encodeURIComponent(projectId)}`, { id: entry.id, quantity: Number(quantity.value), paid: paid.checked });
      if (selected === projectId) await loadReservations(projectId);
      status.textContent = result.receipt === "pending" ? "入金は記録しました。メールは未送信です。予約一覧から再試行できます。" :
        result.receipt === "sent" ? "入金を記録し、支払い完了メールを送信しました。" : "予約内容を保存しました。";
    } catch (error) { showError(error); }
    finally { save.disabled = false; }
  });
  if (!entry.paid && !automationConfig?.outcome) li.append(renderPaymentActions(entry, projectId));
  return li;
}

function renderPaymentActions(entry, projectId) {
  const details = document.createElement("details");
  details.className = "payment-actions";
  const summary = document.createElement("summary");
  summary.textContent = "支払い案内";
  details.append(summary);
  if (stripeConfigured || entry.stripe_managed) {
    const note=document.createElement("p");note.className="field-note";note.textContent=entry.stripe_guide_sent_at?"決済案内送信済み。入金はStripeから自動反映されます。":"予約内容から専用決済URLを発行してメール送信します。";details.append(note);
    if (!entry.stripe_guide_sent_at&&batchEligible) {const actions=document.createElement("div");addEntryAction(actions,"決済案内を送信","stripe-guide",projectId,{id:entry.id},"決済案内を送信しました。");details.append(actions);}else if(!entry.stripe_guide_sent_at){note.textContent="案内可能な時期・目標数に達してから送信できます。";}
    return details;
  }
  const form = document.createElement("form");
  form.className = "payment-link-form";
  const label = document.createElement("label");
  const project = projects.find((item) => item.id === projectId);
  const total = (project?.price || 0) * entry.quantity + entry.shipping_fee;
  label.textContent = entry.shipping_fee > 0 || entry.quantity > 1
    ? `個別決済リンク（総額 ¥${total.toLocaleString("ja-JP")}）` : "個別決済リンク（必要な場合）";
  const url = document.createElement("input");
  Object.assign(url, { type: "url", maxLength: 1500, value: entry.payment_url || "", placeholder: "https://" });
  label.append(url);
  const save = document.createElement("button");
  Object.assign(save, { type: "submit", className: "small-button", textContent: "リンクを保存" });
  const preview = document.createElement("button");
  Object.assign(preview, { type: "button", className: "small-button", textContent: "案内文を作る" });
  form.append(label, save, preview);
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  feedback.className = "field-note payment-feedback";
  details.append(form, feedback);
  let savedUrl = entry.payment_url || "";
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    save.disabled = true;
    preview.disabled = true;
    feedback.textContent = "";
    try {
      await api(`payment-link?id=${encodeURIComponent(projectId)}`, { id: entry.id, checkout_url: url.value });
      savedUrl = url.value.trim();
      feedback.textContent = "個別決済リンクを保存しました。";
    } catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; preview.disabled = false; }
  });
  preview.addEventListener("click", async () => {
    feedback.textContent = "";
    if (url.value.trim() !== savedUrl) {
      feedback.textContent = "変更したリンクを先に保存してください。";
      return;
    }
    preview.disabled = true;
    save.disabled = true;
    try { await showPaymentGuide(projectId, { id: entry.id }); }
    catch (error) { feedback.textContent = error.message; }
    finally { preview.disabled = false; save.disabled = false; }
  });
  return details;
}

function addEntryAction(container, label, route, projectId, body, success) {
  const button = document.createElement("button");
  Object.assign(button, { className: "small-button", type: "button", textContent: label });
  container.append(button);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await api(`${route}?id=${encodeURIComponent(projectId)}`, body);
      if (selected === projectId) await loadReservations(projectId);
      status.textContent = success;
    } catch (error) { showError(error); }
    finally { button.disabled = false; }
  });
}

function renderEntries() {
  const filter = compactCode(pickupSearch.value);
  const matching = filter ? reservations.filter((entry) => entry.pickup_code && (entry.pickup_number != null ? compactCode(entry.pickup_code) === filter : compactCode(entry.pickup_code).includes(filter) || legacyCode(entry).includes(filter))) : reservations;
  $("entries").replaceChildren(...matching.map(renderEntry));
  if (!matching.length) {
    const empty = document.createElement("li");
    empty.textContent = filter ? "一致する受取コードはありません。" : "サイトからの予約はまだありません。";
    $("entries").append(empty);
  }
}

pickupSearch.addEventListener("input", renderEntries);
bulkGuide.addEventListener("click",async()=>{if(batchInProgress||!batchEligible||!selected)return;const projectId=selected, targets=bulkTargets();if(!targets.length||!confirm(`${targets.length}件の認証済み未入金予約者へ支払い案内を送ります。よろしいですか？`))return;batchInProgress=true;updateBulkGuide();let sent=0,failed=0;try{for(const entry of targets){if(selected!==projectId)break;try{await api(`stripe-guide?id=${encodeURIComponent(projectId)}`,{id:entry.id});sent++;}catch(error){failed++;}$("bulk-stripe-status").textContent=`送信済み ${sent}件／失敗 ${failed}件（対象 ${targets.length}件）`;}if(selected===projectId)await loadReservations(projectId);}catch(error){showError(error);}finally{batchInProgress=false;updateBulkGuide();}});

async function loadReservations(projectId) {
  const revision = ++selectionRevision;
  const result = await api(`settings?id=${encodeURIComponent(projectId)}`);
  if (selected !== projectId || revision !== selectionRevision) return;
  for (const input of settings.elements) {
    if (input.name && Object.hasOwn(result.settings, input.name)) input.value = result.settings[input.name];
  }
  stripeConfigured = Boolean(result.stripeConfigured);
  automationConfig=result.automation||{};
  $("automation-enabled").checked=!!automationConfig.enabled;
  $("automation-refunds").checked=!!automationConfig.refundsEnabled;
  $("automation-state").textContent=[automationConfig.enabled?"自動運用：有効":"自動運用：停止",automationConfig.refundsEnabled?"自動返金：有効":"自動返金：停止",automationConfig.outcome?`製造判定：${automationConfig.outcome==="succeeded"?"成立":"不成立"}（${automationConfig.paid}/${automationConfig.goal}個）`:"製造判定：未確定",automationConfig.lastChecked?`最終確認：${new Date(automationConfig.lastChecked).toLocaleString("ja-JP")}`:"",automationConfig.lastError||"",...(automationConfig.notices||[]).map(n=>`${n.kind} ${n.state}: ${n.count}件`),...(automationConfig.refunds||[]).map(n=>`返金 ${n.status}: ${n.count}件`)].filter(Boolean).join(" ／ ");
  reservations = result.reservations;
  $("download").hidden = !reservations.length;
  const { campaign, reserved, paid } = result.data;
  $("offline-label").textContent = campaign.demo ? "サンプルの予約数" : "サイト外で受け付けた予約数";
  $("offline-paid-label").textContent = campaign.demo ? "サンプルの入金数" : "サイト外で確認した入金数";
  $("overview").textContent = `無料予約 ${reserved}個 · 入金済み ${paid}個${result.data.unlimited ? " · 受付上限なし（上限欄の値はこの企画に適用しません）" : ""}`;
  const { reservationGoal } = result.data;
  paymentSettings.elements.checkout_url.value = result.paymentSettings.checkout_url;
  paymentSettings.elements.deadline.value = result.paymentSettings.deadline.slice(0, 16);
  $("payment-progress").textContent = `無料予約 ${reserved}個 / 支払い案内を出す目標 ${reservationGoal}個。`;
  const guideWindowOpen=!result.data.guideAfterClose||(Number.isFinite(Date.parse(campaign.deadline))&&Date.parse(campaign.deadline)<=Date.now());
  batchEligible = !campaign.demo && guideWindowOpen && reserved >= reservationGoal && Date.parse(result.paymentSettings.deadline)>Date.now()+1860000;
  if(!guideWindowOpen) $("payment-progress").textContent+=" 予約締切後に案内を送信します。";
  updateBulkGuide();
  renderEntries();
  $("payment-example-controls").hidden = !campaign.demo;
  $("settings-panel").hidden = false;
  $("payment-panel").hidden = false;
  $("entries-panel").hidden = false;
  loadFanAdmin(projectId).catch(()=>{});
}

async function select(id) {
  selected = id;
  pickupSearch.value = "";
  status.textContent = "";
  $("settings-panel").hidden = true;
  $("payment-panel").hidden = true;
  $("payment-settings-feedback").textContent = "";
  $("entries-panel").hidden = true;
  $("fan-admin")?.remove();
  renderList();
  renderEditor(projects.find((p) => p.id === id));
  if (id) await loadReservations(id);
}

async function load(id) {
  const result = await api("projects");
  projects = result.projects;
  $("intake-note").hidden = result.intakeEnabled;
  $("mail-note").hidden = result.mailConfigured;
  $("workspace").hidden = false;
  login.hidden = true;
  $("admin-code").value = "";
  await select(id ?? projects[0]?.id ?? null);
}

function showError(error) {
  status.textContent = error.message;
  if (error.status === 401) {
    $("workspace").hidden = true;
    login.hidden = false;
  }
}

async function adminLoginAction(action, body = {}) {
  const response = await fetch("/api/admin-login/"+action,{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error),{status:response.status});
  return result;
}
$("send-admin-code").addEventListener("click",async()=>{
  const button=$("send-admin-code");button.disabled=true;
  try {const result=await adminLoginAction("request");adminChallenge=result.id;status.textContent="管理者メールに認証コードを送信しました。";$("admin-code").focus();}
  catch(error){showError(error);}finally{button.disabled=false;}
});
login.addEventListener("submit",async event=>{
  event.preventDefault();
  if (!adminChallenge) {status.textContent="先に認証コードを送信してください。";return;}
  const button=login.querySelector('button[type="submit"]');button.disabled=true;
  try {const result=await adminLoginAction("verify",{id:adminChallenge,code:$("admin-code").value.trim(),remember:$("admin-remember").checked});adminChallenge="";await load();status.textContent=result.remember?"ログインしました。この端末では30日間ログインを保持します。":"ログインしました。";}
  catch(error){showError(error);}finally{button.disabled=false;}
});
$("admin-logout").addEventListener("click",async()=>{
  try {await adminLoginAction("logout");projects=[];reservations=[];selected=null;$("workspace").hidden=true;login.hidden=false;status.textContent="ログアウトしました。";}
  catch(error){status.textContent="ログアウトできませんでした。通信を確認し、再度お試しください。";}
});
$("new-project").addEventListener("click", () => {
  select(null).catch(showError);
  editor.elements.artist.focus();
});
editor.addEventListener("input", updatePath);
editor.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = editor.querySelector('button[type="submit"]');
  button.disabled = true;
  const id = selected;
  const fields = Object.fromEntries(new FormData(editor));
  const body = {
    ...fields, id, price: Number(fields.price),
    deadline: fields.deadline ? fields.deadline + ":00+09:00" : "",
    audioAt: fields.audioAt ? fields.audioAt + ":00+09:00" : "",
    shippingFee: fields.shippingFee === "" ? null : Number(fields.shippingFee),
    reservationOpen: fields.reservationOpen === "on",
  };
  try {
    const result = await api("projects", body);
    await load(result.id);
    status.textContent = "作品を保存しました。";
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});

settings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = settings.querySelector("button");
  button.disabled = true;
  const id = selected;
  try {
    const body = Object.fromEntries([...new FormData(settings)].map(([name, value]) => [name, Number(value)]));
    await api(`settings?id=${encodeURIComponent(id)}`, body);
    if (id === selected) await loadReservations(id);
    status.textContent = "予約の条件を保存しました。";
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});

paymentSettings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = paymentSettings.querySelector("button");
  const projectId = selected;
  const feedback = $("payment-settings-feedback");
  button.disabled = true;
  feedback.textContent = "";
  const { deadline, checkout_url } = Object.fromEntries(new FormData(paymentSettings));
  try {
    await api(`payment-settings?id=${encodeURIComponent(projectId)}`, {
      checkout_url, deadline: deadline ? deadline + ":00+09:00" : "",
    });
    if (selected === projectId) feedback.textContent = "支払い設定を保存しました。";
  } catch (error) { if (selected === projectId) feedback.textContent = error.message; }
  finally { button.disabled = false; }
});

async function showPaymentGuide(projectId, body) {
  const guide = await api(`payment-guide?id=${encodeURIComponent(projectId)}`, body, "POST");
  if (selected !== projectId) return;
  $("payment-guide-title").textContent = guide.demo ? "支払い案内の見本" : "支払い案内";
  $("payment-guide-note").textContent = guide.demo ? "この見本は送信や決済を行わずに文面を確認するためのものです。" :
    "文面をコピーして、予約者へ送ってください。";
  $("payment-guide-text").value = `件名：${guide.subject}\n\n${guide.text}`;
  $("payment-copy-status").textContent = "";
  guideDialog.showModal();
}

$("payment-example").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try { await showPaymentGuide(selected, { quantity: Number($("payment-example-quantity").value) }); }
  catch (error) { $("payment-settings-feedback").textContent = error.message; }
  finally { button.disabled = false; }
});
$("close-payment-guide").addEventListener("click", () => guideDialog.close());
$("copy-payment-guide").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("payment-guide-text").value);
    $("payment-copy-status").textContent = "コピーしました。";
  } catch {
    $("payment-guide-text").focus();
    $("payment-guide-text").select();
    $("payment-copy-status").textContent = "選択した文面をコピーしてください。";
  }
});

$("copy-url").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("view-project").href);
    status.textContent = "作品のURLをコピーしました。";
  } catch { status.textContent = "作品ページへのリンクを長押しして、URLをコピーしてください。"; }
});

function csvCell(value) {
  let cell = String(value ?? "");
  if (/^[\s\uFEFF]*[=+@-]/u.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

$("download").addEventListener("click", () => {
  const rows = [["予約番号", "お名前", "メール", "個数", "入金済み", "受付日時", "メール認証", "受取方法", "送料", "郵便番号", "配送先住所", "受取コード", "受取・発送日時"],
    ...reservations.map((entry) => [
      entry.id, entry.name, entry.email, entry.quantity, entry.paid ? "はい" : "いいえ", entry.created_at, entry.email_verified_at,
      entry.fulfillment === "shipping" ? "自宅配送" : "会場受取", entry.shipping_fee, entry.postal_code, entry.shipping_address,
      entry.pickup_code, entry.pickup_at,
    ])];
  const url = URL.createObjectURL(new Blob(["\uFEFF", rows.map((row) => row.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `touchcd-${projects.find((p) => p.id === selected)?.slug || "reservations"}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

load().catch((error) => {
  if (error.status === 401) login.hidden = false;
  else showError(error);
});


function fanAdminEl(tag,text,cls){
  const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;
}
function fanAdminButton(label,fn){
  const el=fanAdminEl("button",label,"small-button");el.type="button";el.addEventListener("click",fn);return el;
}
function fanAdminField(form,label,name,value="",type="text"){
  const row=fanAdminEl("label",label),input=document.createElement(type==="textarea"?"textarea":"input");
  if(type!=="textarea")input.type=type;input.name=name;
  if(type==="checkbox")input.checked=Boolean(value);else input.value=value??"";
  row.append(input);form.append(row);return input;
}
async function loadFanAdmin(projectId){
  if(selected!==projectId)return;
  $("fan-admin")?.remove();
  const section=fanAdminEl("section",null,"admin-card");section.id="fan-admin";
  section.append(fanAdminEl("h2","集客・ファンコミュニティ"));
  const feedback=fanAdminEl("p");feedback.setAttribute("role","status");section.append(feedback);
  $("entries-panel").before(section);
  if(projects.find(p=>p.id===projectId)?.demo){section.hidden=true;return;}
  const route="fans?id="+encodeURIComponent(projectId);
  let result;
  try{result=await api(route);}catch(e){feedback.textContent=e.message;return;}
  if(selected!==projectId||!section.isConnected)return;
  const action=async(body,button)=>{
    button.disabled=true;feedback.textContent="";
    try{await api(route,body);if(selected===projectId){await loadFanAdmin(projectId);const f=$("fan-admin")?.querySelector("[role=status]");if(f)f.textContent="保存しました。";}}
    catch(e){feedback.textContent=e.message;button.disabled=false;}
  };
  const counts=fanAdminEl("p","お気に入り "+(result.subscriptions.find(x=>x.scope==="favorite")?.count||0)+"人 ／ アーティストフォロー "+(result.subscriptions.find(x=>x.scope==="follow")?.count||0)+"人");
  if(result.growth){const g=result.growth;section.append(fanAdminEl("h3","アーティスト別ファン獲得"),fanAdminEl("p","無料ファン "+g.members+"人 ／ 紹介経由 "+g.referred+"人 ／ 週間通知 "+g.weekly+"人"),fanAdminEl("p","紹介訪問 "+g.visits+"セッション ／ 予約 "+g.reservations+"件・"+g.units+"個"));}
   section.append(counts,fanAdminEl("p","通知履歴："+(result.notices.map(n=>n.status+" "+n.count+"件").join(" / ")||"なし")));
  const giftBox=fanAdminEl("section");giftBox.append(fanAdminEl("h3","追加購入・贈り物の効果（導入後）"));
  const giftStatus=fanAdminEl("p","読み込み中");giftBox.append(giftStatus);section.append(giftBox);
  try{
    const g=await api("gift-report?id="+encodeURIComponent(projectId));
    if(selected===projectId&&section.isConnected){
      giftStatus.remove();
      const rows=[["計測対象の予約",g.tracked_orders+"件"],["無料予約後に増えた個数",g.reserve_added_units+"個"],["決済前に増えた個数",g.payment_added_units+"個"],["入金済み追加購入率",g.extra_purchase_rate==null?"未集計":(100*g.extra_purchase_rate).toFixed(1)+"%（"+g.increased_paid_orders+"/"+g.paid_orders+"件）"],["入金済み追加個数",g.extra_paid_units+"個"],["決済案内リンク経由入金（返金前・送料込）",Number(g.guide_link_gross_sales).toLocaleString("ja-JP")+"円"],["紹介経由の認証済み予約",g.referral_reservations+"件・"+g.referral_units+"個"]];
      const table=fanAdminEl("table");for(const [label,value] of rows){const row=fanAdminEl("tr");row.append(fanAdminEl("th",label),fanAdminEl("td",value));table.append(row);}giftBox.append(table,fanAdminEl("p","導入後に専用リンクを発行した予約のみ。メール経由は案内リンクから決済を開始した入金済み注文の合計で、純増効果や返金控除後の売上ではありません。","field-note"));
    }
  }catch(e){giftStatus.textContent="集計を取得できませんでした。";}
  section.append(fanAdminEl("h3","予約ファネル・離脱分析（導入後）"));
  const metrics=new Map((result.funnel||[]).map(x=>[x.event,Number(x.sessions)]));
  const steps=[["page_view","作品閲覧"],["reserve_open","予約フォームを開く"],["form_submit","入力完了・認証コードを要求"],["code_sent","認証コード送信成功"],["verify_attempt","認証実行"],["reserve_complete","予約完了"]];
  const ft=document.createElement("table"),fh=document.createElement("tr");
  ["段階","セッション","前段階との差（参考）"].forEach(x=>fh.append(fanAdminEl("th",x)));ft.append(fh);
  let prev=null;for(const [key,label] of steps){const n=metrics.get(key)||0,tr=document.createElement("tr");[label,String(n),prev===null?"—":String(prev-n)].forEach(x=>tr.append(fanAdminEl("td",x)));ft.append(tr);prev=n;}
  const total=metrics.get("page_view")||0,completed=metrics.get("reserve_complete")||0;
  section.append(fanAdminEl("p",total?"予約完了率 "+(100*completed/total).toFixed(1)+"% ／ 未完了 "+Math.max(0,total-completed)+"セッション":"導入後の閲覧データはまだありません。"),ft);
  const extra=[["reserve_link","予約欄へのリンク"],["audio_play","試聴"],["page_product","商品詳細"],["page_experience","利用方法"],["scroll_half","50%スクロール"],["stay_30s","30秒時点で表示中"],["form_start","入力開始"],["form_invalid","必須項目などの入力エラー"],["send_error","コード送信エラー"],["verify_error","認証エラー"],["reserve_close","完了前にフォームを閉じる"]];
  const list=fanAdminEl("ul");for(const [key,label] of extra)list.append(fanAdminEl("li",label+"："+(metrics.get(key)||0)+"セッション"));section.append(list,fanAdminEl("p","導入前の離脱は復元できません。同一セッション内の各イベントの集計であり、進行中・再試行も含みます。差は離脱確定数ではありません。入力内容・氏名・メール・住所・認証コードは記録しません。","field-note"));
  section.append(fanAdminEl("h3","予約を迷っている理由（任意回答）"));
  const reasonLabels=[["reason_contents","収録内容が不明"],["reason_price","価格・送料"],["reason_how","使い方"],["reason_timing","受取時期・方法"],["reason_form","予約手続き"],["reason_later","検討中"],["reason_other","その他"]];
  const reasons=fanAdminEl("ul");for(const [key,label] of reasonLabels)reasons.append(fanAdminEl("li",label+"："+(metrics.get(key)||0)+"件"));section.append(reasons,fanAdminEl("p","任意回答者のみの集計です。全離脱者の理由とは限りません。","field-note"));
  const fields=[["name","名前"],["email","メール"],["quantity","個数"],["fulfillment","受取方法"],["postalCode","郵便番号"],["shippingAddress","住所"],["consent","同意欄"]];const errors=fanAdminEl("ul");for(const [key,label] of fields)errors.append(fanAdminEl("li",label+"："+(metrics.get("invalid_"+key)||0)+"セッション"));section.append(fanAdminEl("h3","入力エラーの発生箇所"),errors);
  section.append(fanAdminEl("h3","流入元別の集客実績"));
  const table=document.createElement("table");const th=document.createElement("tr");
  ["流入元","種別","計測セッション","有効予約件数","予約個数"].forEach(t=>th.append(fanAdminEl("th",t)));table.append(th);
  const rows=new Map();
  for(const v of [...result.visits,...result.reserved]){
    const key=v.source+"|"+v.medium,prev=rows.get(key)||{source:v.source,medium:v.medium,visits:0,reservations:0,quantity:0};
    rows.set(key,{...prev,...v});
  }
  for(const r of rows.values()){const tr=document.createElement("tr");[r.source,r.medium,r.visits,r.reservations,r.quantity].forEach(v=>tr.append(fanAdminEl("td",String(v))));table.append(tr);}
  section.append(table,fanAdminEl("p","訪問数はブラウザセッションの概算です。予約は認証済み・現在有効なもの。導入前は unknown と表示されます。","field-note"));
  section.append(fanAdminButton("集計を更新",()=>loadFanAdmin(projectId)));
  section.append(fanAdminEl("h3","応援メッセージの承認"));
  const messages=fanAdminEl("div",null,"fan-admin-list");
  for(const m of result.messages){
    const card=fanAdminEl("article");card.append(fanAdminEl("strong",m.nickname+" ／ "+({pending:"承認待ち",approved:"公開中",rejected:"非公開"}[m.status])),fanAdminEl("p",m.message));
    for(const [status,label] of [["approved","承認して公開"],["rejected","非公開にする"],["pending","承認待ちへ戻す"]]){
      if(m.status===status)continue;
      const button=fanAdminButton(label,()=>action({action:"moderate",id:m.reservation_id,status},button));card.append(button);
    }
    messages.append(card);
  }
  if(!result.messages.length)messages.append(fanAdminEl("p","メッセージはまだありません。"));
  section.append(messages,fanAdminEl("h3","活動報告・投稿"));
  const postList=fanAdminEl("div",null,"fan-admin-list"),postForm=document.createElement("form");
  let editId=null;
  const postTitle=fanAdminField(postForm,"タイトル","title");postTitle.required=true;postTitle.maxLength=100;
  const postBody=fanAdminField(postForm,"本文","body","","textarea");postBody.required=true;postBody.maxLength=4000;postBody.rows=5;
  const published=fanAdminField(postForm,"内容を確認し公開する（未選択は下書き）","published",false,"checkbox");
  const savePost=fanAdminEl("button","活動報告を保存","primary");savePost.type="submit";
  postForm.append(savePost,fanAdminButton("新規投稿に切り替える",()=>{editId=null;postForm.reset();savePost.textContent="活動報告を保存";}));
  postForm.addEventListener("submit",e=>{e.preventDefault();action({action:"post",id:editId,title:postTitle.value,body:postBody.value,published:published.checked},savePost);});
  for(const p of result.posts){
    const card=fanAdminEl("article");card.append(fanAdminEl("strong",p.title+" ／ "+(p.published?"公開中":"下書き")),fanAdminEl("p",p.body));
    card.append(fanAdminButton("編集",()=>{editId=p.id;postTitle.value=p.title;postBody.value=p.body;published.checked=!!p.published;savePost.textContent="変更を保存";postTitle.focus();}));
    const hide=fanAdminButton(p.published?"非公開にする":"公開する",()=>{if(!p.published&&!confirm("内容を確認して公開しますか？"))return;action({action:"post",id:p.id,title:p.title,body:p.body,published:!p.published},hide);});
    const del=fanAdminButton("削除",()=>{if(confirm("この活動報告を削除しますか？"))action({action:"deletePost",id:p.id},del);});
    card.append(hide,del);postList.append(card);
  }
  section.append(postForm,postList,fanAdminEl("h3","楽曲試聴プレーヤー"));
  const audioForm=document.createElement("form"),c=result.content||{};
  const audioTitle=fanAdminField(audioForm,"楽曲名","title",c.audio_title);audioTitle.maxLength=100;
  const audioUrl=fanAdminField(audioForm,"直接音声ファイルURL（HTTPS・MP3等）","url",c.audio_url,"url");audioUrl.maxLength=1000;
  const audioFile=fanAdminField(audioForm,"試聴用MP3を直接アップロード（600KB以内）","file","","file");audioFile.accept=".mp3,audio/mpeg";
  if(projectId==="izumi-wada-jazz-date"&&!audioTitle.value)audioTitle.value="JUST THE TWO OF US / IZUMI WADA（30秒試聴）";
  const audioOn=fanAdminField(audioForm,"試聴を公開する","approved",!!c.audio_approved,"checkbox");
  const rights=fanAdminField(audioForm,"アーティスト本人・権利者から一般公開の承認を得ています（保存ごとに確認）","rights",false,"checkbox");
  const audioSave=fanAdminEl("button","試聴設定を保存","primary");audioSave.type="submit";
  audioForm.append(fanAdminEl("p","購入者限定音源や未承認の音源を公開しないでください。承認されるまではファン側に表示されません。","field-note"),audioSave);
  audioForm.addEventListener("submit",async e=>{
    e.preventDefault();
    const file=audioFile.files[0];
    if(!file){action({action:"audio",title:audioTitle.value,url:audioUrl.value,approved:audioOn.checked,rightsConfirmed:rights.checked},audioSave);return;}
    if(file.size>600000||!file.name.toLowerCase().endsWith(".mp3")){feedback.textContent="600KB以内のMP3を選択してください。";return;}
    if(!audioOn.checked||!rights.checked||!audioTitle.value.trim()){feedback.textContent="楽曲名・公開設定・権利者の承認を確認してください。";return;}
    audioSave.disabled=true;
    try{
      const data=new Uint8Array(await file.arrayBuffer());let raw="";
      for(let i=0;i<data.length;i+=8192)raw+=String.fromCharCode(...data.subarray(i,i+8192));
      if(selected!==projectId)return;
      await action({action:"audioUpload",title:audioTitle.value,base64:btoa(raw),approved:true,rightsConfirmed:true},audioSave);
    }catch(e){feedback.textContent=e.message;audioSave.disabled=false;}
  });
  section.append(audioForm,fanAdminEl("h3","ファン参加型アンケート"));
  const pollForm=document.createElement("form");
  const question=fanAdminField(pollForm,"質問","question",c.question);question.required=true;question.maxLength=160;
  const options=fanAdminField(pollForm,"選択肢（2〜8件、1行に1件）","options",JSON.parse(c.options||"[]").join("\n"),"textarea");options.required=true;options.rows=5;
  const pollOpen=fanAdminField(pollForm,"内容を確認しアンケートを公開する","open",!!c.poll_open,"checkbox");
  const pollSave=fanAdminEl("button","アンケート設定を保存","primary");pollSave.type="submit";
  pollForm.append(fanAdminEl("p","質問・選択肢を変更すると新規アンケートになり、現在の集計には旧投票を含めません。メール認証で1人1票。","field-note"),pollSave);
  pollForm.addEventListener("submit",e=>{e.preventDefault();action({action:"poll",question:question.value,options:options.value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean),open:pollOpen.checked},pollSave);});
  section.append(pollForm);
  if(c.poll_id){const list=fanAdminEl("ul");JSON.parse(c.options||"[]").forEach((x,i)=>list.append(fanAdminEl("li",x+"："+(result.votes.find(v=>v.choice===i)?.count||0)+"票")));section.append(list);}
}
